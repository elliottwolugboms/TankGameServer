// Run in your server folder:   node apply-edits.js server.js
// Adds the NexusWager edits to your server file and keeps a backup.
const fs = require("fs");

const file = process.argv[2] || "server.js";
if (!fs.existsSync(file)) stop(`Can't find ${file}. Use your server file's real name.`);

const original = fs.readFileSync(file, "utf8");
let code = original.replace(/\r\n/g, "\n");
if (code.includes('require("./wager")')) stop("This file is already edited.");

function stop(reason) {
    console.error("Nothing was changed. " + reason);
    process.exit(1);
}

function edit(name, pattern, replacement, expected = 1) {
    const found = (code.match(new RegExp(pattern.source, "g")) || []).length;
    if (found !== expected) stop(`Edit "${name}" matched ${found} times, expected ${expected}.`);
    code = code.replace(new RegExp(pattern.source, "g"), replacement);
}

edit("load wager.js", /const rooms = new Map\(\);/, () =>
    'const rooms = new Map();\n\nconst wager = require("./wager")({ rooms, makeTank, respawnTank, send, finish });');

edit("finish: save end message", /broadcast\(room, \{\s*type: "end",([\s\S]*?)\}\)\)\s*\}\);/, (m, body) =>
    'room.endMessage = {\n        type: "end",\n        matchId: room.matchId || "",' + body +
    '}))\n    };\n\n    broadcast(room, room.endMessage);\n\n    if (room.wager) wager.finished(room, winner, decidedBy);');

edit("time up", /if \(!room\.over && room\.timeLeft <= 0\) \{/, () =>
    'if (!room.over && room.timeLeft <= 0) {\n\n        if (room.wager) {\n            wager.timeUp(room);\n            return;\n        }');

edit("wager messages", /(typeof message !== "object"\) \{[\s\S]*?return;\n        \})/, (m, block) =>
    block + '\n\n        if (wager.handle(ws, message)) return;\n\n        if (ws.wager) {\n            room = ws.wager.room;\n            tank = ws.wager.tank;\n        }');

edit("block fake enemies", /if \(room\.tanks\[0\] !== tank\) \{/, () =>
    "if (room.wager || room.tanks[0] !== tank) {", 2);

edit("disconnect", /ws\.on\("close", \(\) => \{/, () =>
    'ws.on("close", () => {\n\n        if (ws.wager) return; // wager.js handles these');

fs.writeFileSync(file + ".backup", original);
fs.writeFileSync(file, code);
console.log(`Done. ${file} is updated; your old version is ${file}.backup`);
