// NexusWager connector — for studios that already have their own real-time
// multiplayer server (racing, shooters, combat…). Drop this ONE file into your
// Node.js server. No packages needed (Node 18+).
//
// It does everything NexusWager needs, and nothing else:
//   - checks each player's match ticket with NexusWager (and keeps it one-time)
//   - tells you when both players of a match have arrived
//   - signs and reports the result (win, forfeit or void) exactly once
//   - picks your test or live key automatically per match
//
// Usage:
//   const nexuswager = require("./nexuswager-connector").create();   // reads settings from the environment
//
//   // A player's app connected and sent the ticket from the NexusWager link:
//   const seat = await nexuswager.join(ticket, playerId);
//   //   seat = { matchId, playerId, players: [idA, idB], isTest, allJoined }
//   //   Put this player into YOUR room for seat.matchId. Start the race/fight when allJoined is true.
//
//   // The match is over — call exactly one of:
//   nexuswager.win(matchId, winnerId, { scores: { [idA]: 3, [idB]: 1 }, decidedBy: "score" });
//   nexuswager.forfeit(matchId, quitterId);        // the other player wins
//   nexuswager.voidMatch(matchId, "both-quit");    // both left → stakes back minus fees
//   nexuswager.voidMatch(matchId, "failed");       // your server failed → full refund
//
// Settings (environment variables, or pass them to create({...})):
//   NEXUSWAGER_URL, GAME_ID, NEXUSWAGER_LIVE_KEY, NEXUSWAGER_TEST_KEY,
//   RESULT_SIGNING_PRIVATE_KEY (run `node setup.js` to create it)
//
// Rules you must follow (NexusWager rejects anything else):
//   - No draws: rematch → your tie-break → your backup tie-break, then report a winner.
//   - Your SERVER decides the winner. Never trust a winner/score sent by a phone.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

class NexusWagerError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

function readPem(value) {
  if (!value) return "";
  const v = String(value).trim();
  if (v.includes("BEGIN")) return v.replace(/\\n/g, "\n");
  return Buffer.from(v, "base64").toString("utf8");
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

function peekClaims(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Creates the connector. Options override environment variables:
 *   { url, gameId, liveKey, testKey, privateKey, envFile, log }
 */
function create(options = {}) {
  loadDotEnv(options.envFile || path.join(process.cwd(), ".env"));
  const cfg = {
    url: (options.url || process.env.NEXUSWAGER_URL || "http://dev-sdkbackend.nexuswagerexp.com:8080").replace(/\/+$/, ""),
    gameId: options.gameId || process.env.GAME_ID || "",
    liveKey: options.liveKey || process.env.NEXUSWAGER_LIVE_KEY || "",
    testKey: options.testKey || process.env.NEXUSWAGER_TEST_KEY || "",
    privateKey: readPem(options.privateKey || process.env.RESULT_SIGNING_PRIVATE_KEY),
  };
  const log = options.log || ((...a) => console.log(new Date().toISOString(), "[nexuswager]", ...a));
  const missing = ["gameId", "liveKey", "testKey", "privateKey"].filter((k) => !cfg[k]);
  if (missing.length) log("WARNING — not set yet:", missing.join(", "));

  const matches = new Map(); // matchId → { matchId, gameId, developerId, players, isTest, tickets, joined, finished }

  const keyFor = (isTest) => {
    const key = isTest ? cfg.testKey : cfg.liveKey;
    if (!key) throw new NexusWagerError(isTest ? "NEXUSWAGER_TEST_KEY is not set" : "NEXUSWAGER_LIVE_KEY is not set", 500);
    return key;
  };

  async function post(route, body, isTest) {
    const res = await fetch(`${cfg.url}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "sdk-api-key": keyFor(isTest) },
      body: JSON.stringify(body),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { ok: res.ok && json?.success !== false, status: res.status, json };
  }

  function sign(claims) {
    if (!cfg.privateKey) throw new NexusWagerError("RESULT_SIGNING_PRIVATE_KEY is not set — run `node setup.js`", 500);
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const body = b64url(JSON.stringify({ ...claims, iat: now, exp: now + 600 }));
    return `${head}.${body}.${b64url(crypto.sign("RSA-SHA256", Buffer.from(`${head}.${body}`), cfg.privateKey))}`;
  }

  /**
   * A player arrived with the ticket from their NexusWager link.
   * Returns { matchId, playerId, players, isTest, allJoined }.
   * Throws NexusWagerError (with NexusWager's reason) if the ticket is refused —
   * disconnect that player.
   */
  async function join(ticket, playerId) {
    if (typeof ticket !== "string" || !ticket) throw new NexusWagerError("ticket is required", 400);
    const isTest = peekClaims(ticket)?.isTest === true;
    const r = await post("/sdk/external/tickets/redeem", { ticket }, isTest);
    if (!r.ok || !r.json?.data) throw new NexusWagerError(String(r.json?.message || `Ticket refused (HTTP ${r.status})`), r.status);
    const d = r.json.data;
    if (cfg.gameId && d.gameId !== cfg.gameId) {
      console.error(`[nexuswager] Ticket is for game ${d.gameId}, but GAME_ID is ${cfg.gameId}. Copy the Game ID from the Integration Center page of the game you're testing, then restart.`);
      throw new NexusWagerError("This ticket is for a different game (check GAME_ID on the game server)", 403);
    }
    const players = d.players || [];
    if (!players.includes(playerId)) throw new NexusWagerError("playerId is not one of this ticket's players", 403);

    let m = matches.get(d.matchId);
    if (!m) {
      m = { matchId: d.matchId, gameId: d.gameId, developerId: d.developerId, players, isTest, tickets: {}, joined: new Set(), finished: false };
      matches.set(m.matchId, m);
    }
    m.tickets[playerId] = d.jti;
    m.joined.add(playerId);
    const allJoined = players.every((p) => m.joined.has(p));
    log(m.matchId, isTest ? "(test)" : "", "joined:", playerId, allJoined ? "— all players in" : "");
    return { matchId: m.matchId, playerId, players: [...players], isTest, allJoined };
  }

  /** Signs and sends the result; retries network/server errors. Resolves true when accepted. */
  async function report(m, result) {
    if (m.finished) return false; // one result per match — later calls are ignored
    m.finished = true;
    const claims = {
      matchId: m.matchId,
      gameId: m.gameId,
      developerId: m.developerId,
      ticketJti: Object.values(m.tickets)[0],
      winnerId: result.isVoid ? null : result.winnerId,
      isDraw: false,
      ...(result.isVoid ? { isVoid: true, voidType: result.voidType } : { decidedBy: result.decidedBy || "score" }),
      players: m.players.map((p) => ({ playerId: p, score: Number(result.scores?.[p] ?? 0) })),
    };
    const signedResult = sign(claims);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const r = await post("/sdk/external/results", { signedResult }, m.isTest);
        const msg = String(r.json?.message || `HTTP ${r.status}`);
        if (r.ok || /already reported/i.test(msg)) {
          log(m.matchId, "result accepted:", result.isVoid ? `void (${result.voidType})` : `winner ${result.winnerId}`);
          setTimeout(() => matches.delete(m.matchId), 60 * 60 * 1000).unref();
          return true;
        }
        if (r.status < 500) {
          log(m.matchId, "RESULT REJECTED:", msg, "— see Integration Center → Connection log");
          return false;
        }
      } catch (e) {
        log(m.matchId, "report attempt failed:", e.message);
      }
      await new Promise((ok) => setTimeout(ok, 2000 * (attempt + 1)));
    }
    log(m.matchId, "RESULT NOT DELIVERED after retries — NexusWager will refund this match automatically");
    return false;
  }

  function get(matchId) {
    const m = matches.get(matchId);
    if (!m) throw new NexusWagerError(`Unknown match ${matchId} — call join() first`, 404);
    return m;
  }

  return {
    join,
    /** End the match with a winner. scores: { playerId: number }. decidedBy: score | rematch | tiebreak | tiebreak-backup | forfeit */
    win: (matchId, winnerId, { scores = {}, decidedBy = "score" } = {}) => {
      const m = get(matchId);
      if (!m.players.includes(winnerId)) throw new NexusWagerError("winnerId is not a player in this match", 400);
      return report(m, { winnerId, scores, decidedBy });
    },
    /** This player quit or disconnected for good — the other player wins. */
    forfeit: (matchId, quitterId) => {
      const m = get(matchId);
      return report(m, { winnerId: m.players.find((p) => p !== quitterId), scores: {}, decidedBy: "forfeit" });
    },
    /** Nobody won. "both-quit" = stakes back minus fees; "failed" = full refund (your fault, not the players'). */
    voidMatch: (matchId, voidType = "failed") => report(get(matchId), { isVoid: true, voidType }),
    /** Has this match's result been sent? */
    isFinished: (matchId) => Boolean(matches.get(matchId)?.finished),
    NexusWagerError,
  };
}

module.exports = { create, NexusWagerError };
