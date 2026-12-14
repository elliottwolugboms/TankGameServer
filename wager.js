// wager.js — NexusWager matches for the tank server. Normal room-code games are not affected.
const crypto = require("crypto");

const JOIN_WINDOW_MS = 120000;  // opponent never arrives -> full refund
const RECONNECT_MS = 15000;     // disconnected longer than this -> forfeit
const REMATCH_SECONDS = 60;
const AMMO_REFILL_MS = 3000;    // one shot back this often

module.exports = function createWager({ rooms, makeTank, respawnTank, send, finish }) {

    const nexuswager = require("./nexuswager-connector").create();
    const sessions = new Map(); // sessionToken -> { room, playerId }

    function attach(ws, room, playerId) {
        const seat = room.seats[playerId];
        const old = seat.ws;
        clearTimeout(seat.timer);
        seat.ws = ws;
        const tank = room.tanks.find(t => t.playerId === playerId) || null;
        if (tank) tank.ws = ws;
        ws.wager = { room, tank };
        ws.on("close", () => left(ws, room, playerId));
        if (old && old !== ws) old.close();
        send(ws, { type: "joined", roomCode: room.roomCode, playerId, sessionToken: seat.token });
    }

    function left(ws, room, playerId) {
        const seat = room.seats[playerId];
        if (room.over || seat.ws !== ws) return;
        seat.ws = null;
        const tank = room.tanks.find(t => t.playerId === playerId);
        if (!tank) return; // still waiting: the join timer covers this
        tank.ws = null;
        tank.input = { moveX: 0, moveY: 0, fire: false };
        startForfeitTimer(room, playerId);
    }

    function startForfeitTimer(room, playerId) {
        const seat = room.seats[playerId];
        clearTimeout(seat.timer);
        seat.timer = setTimeout(() => {
            if (room.over || seat.ws) return;
            const opponent = room.tanks.find(t => t.playerId !== playerId);
            if (opponent.ws) finish(room, opponent, "forfeit");
            else finish(room, null, "both-quit");
        }, RECONNECT_MS);
    }

    async function join(ws, message) {
        const seat = await nexuswager.join(message.ticket, message.playerId);
        const roomCode = "nw:" + seat.matchId; // lowercase, so it can't be typed in as a room code
        let room = rooms.get(roomCode);

        if (!room) {
            room = {
                roomCode, matchId: seat.matchId, wager: true, seats: {},
                tanks: [], bullets: [], enemies: new Map(), enemyBullets: [],
                pickups: new Map(), running: false, over: false, rematch: false,
                timeLeft: 0, tick: 0
            };
            rooms.set(roomCode, room);
            room.joinTimer = setTimeout(() => finish(room, null, "failed"), JOIN_WINDOW_MS);
        }

        const token = crypto.randomBytes(24).toString("hex");
        room.seats[seat.playerId] = { ws: null, token, timer: null };
        sessions.set(token, { room, playerId: seat.playerId });
        attach(ws, room, seat.playerId);

        // The connection may have dropped while the ticket was being checked.
        if (ws.readyState !== 1) left(ws, room, seat.playerId);

        if (!seat.allJoined || room.running || room.over) return;

        clearTimeout(room.joinTimer);

        room.tanks = seat.players.map((id, index) => {
            const tank = makeTank(index, id);
            const s = room.seats[id];
            tank.ws = s.ws;
            if (s.ws) s.ws.wager.tank = tank;
            return tank;
        });

        room.running = true;
        room.timeLeft = 180;

        room.ammoTimer = setInterval(() => {
            for (const tank of room.tanks) {
                if (tank.hp > 0 && tank.ammo < tank.maxAmmo) tank.ammo++;
            }
        }, AMMO_REFILL_MS);

        for (const tank of room.tanks) {
            send(tank.ws, { type: "start", roomCode });
            if (!tank.ws) startForfeitTimer(room, tank.playerId);
        }
    }

    // Returns true if the message was a NexusWager message.
    function handle(ws, message) {
        if (message.type === "nexuswager_join") {
            if (ws.wager || ws.joining) return true;
            ws.joining = true;
            join(ws, message).catch(error => {
                console.error("NexusWager join failed:", error.message);
                send(ws, { type: "error", message: error.message });
                ws.close();
            });
            return true;
        }

        if (message.type === "nexuswager_rejoin") {
            if (ws.wager) return true;
            const s = sessions.get(message.sessionToken);
            if (!s) {
                send(ws, { type: "error", message: "Match no longer exists." });
                ws.close();
            } else if (s.room.over) {
                send(ws, s.room.endMessage);
            } else {
                attach(ws, s.room, s.playerId);
            }
            return true;
        }

        return false;
    }

    // NO DRAWS: kills -> one rematch -> damage -> fewer shots -> coin flip.
    function timeUp(room) {
        const [a, b] = room.tanks;

        if (a.kills !== b.kills) {
            finish(room, a.kills > b.kills ? a : b, room.rematch ? "rematch" : "score");
        } else if (!room.rematch) {
            room.rematch = true;
            room.timeLeft = REMATCH_SECONDS;
            room.bullets = [];
            room.tanks.forEach(tank => respawnTank(room, tank));
        } else if (a.dmgDealt !== b.dmgDealt) {
            finish(room, a.dmgDealt > b.dmgDealt ? a : b, "tiebreak");
        } else if (a.shots !== b.shots) {
            finish(room, a.shots < b.shots ? a : b, "tiebreak-backup");
        } else {
            finish(room, room.tanks[crypto.randomInt(0, 2)], "tiebreak-backup");
        }
    }

    // Called once by finish(): report to NexusWager and clean up.
    function finished(room, winner, decidedBy) {
        clearTimeout(room.joinTimer);
        clearInterval(room.ammoTimer);
        Object.values(room.seats).forEach(s => clearTimeout(s.timer));

        try {
            if (!winner) {
                nexuswager.voidMatch(room.matchId, decidedBy);
            } else if (decidedBy === "forfeit") {
                const quitter = room.tanks.find(t => t !== winner);
                nexuswager.forfeit(room.matchId, quitter.playerId);
            } else {
                const scores = Object.fromEntries(room.tanks.map(t => [t.playerId, t.kills]));
                nexuswager.win(room.matchId, winner.playerId, { scores, decidedBy });
            }
        } catch (error) {
            console.error("NexusWager report failed:", error.message);
        }

        // A match voided before it started has no tanks, so tell the waiting player here.
        if (!room.tanks.length) {
            Object.values(room.seats).forEach(s => send(s.ws, room.endMessage));
        }

        // Keep the result for a while, for a player who reconnects late.
        setTimeout(() => {
            Object.values(room.seats).forEach(s => sessions.delete(s.token));
        }, 10 * 60 * 1000).unref();
    }

    return { handle, timeUp, finished };
};
