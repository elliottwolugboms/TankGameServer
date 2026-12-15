// Run in your Godot project folder:   node apply-level-edits.js path/to/level.gd
// Adds the NexusWager changes to your level script and keeps a backup.
const fs = require("fs");

const file = process.argv[2];
if (!file || !fs.existsSync(file)) stop("Give the path to your level script, e.g. node apply-level-edits.js level.gd");

const original = fs.readFileSync(file, "utf8");
let code = original.replace(/\r\n/g, "\n");
if (code.includes("_on_wager_ticket")) stop("This file is already edited.");

function stop(reason) {
    console.error("Nothing was changed. " + reason);
    process.exit(1);
}

function edit(name, anchor, addition, where) {
    const parts = code.split(anchor);
    if (parts.length !== 2) stop(`Edit "${name}" matched ${parts.length - 1} times, expected 1.`);
    code = where === "before" ? parts[0] + addition + anchor + parts[1] : parts[0] + anchor + addition + parts[1];
}

edit("A: variables",
    "@onready var players: Node2D = $Players\n",
    "@onready var nexus = $NexusWagerLauncher\nvar wager_match: bool = false\n");

edit("B: end of _ready",
    "\t# Initialize the HUD buttons.\n\tupdate_hud_mode()\n",
    `
	nexus.ticket_received.connect(_on_wager_ticket)
	nexus.match_failed.connect(_on_online_error)

	# The match link may be what started the app.
	var waiting: Dictionary = nexus.take_pending_ticket()

	if not waiting.is_empty():
		_on_wager_ticket(waiting["ticket"], waiting["player_id"])
`);

edit("C: wager ticket function",
    '\tprint("Online error: ", message)\n',
    `

func _on_wager_ticket(ticket: String, nexus_player_id: String) -> void:

	wager_match = true

	_set_status("Joining your NexusWager match...")
	_set_buttons_enabled(false)

	OnlineNetwork.join_wager_match(ticket, nexus_player_id)
`);

edit("D: remove AI enemies",
    "\t# Hide Pause and show Online Exit.\n\tupdate_hud_mode()\n",
    `
	# AI enemies are run by a player's phone, so leave them out of money matches.
	if wager_match:
		for enemy in online_enemies.values():
			if is_instance_valid(enemy):
				enemy.queue_free()
`);

edit("E: return to NexusWager",
    "\t# Online match has ended. Restore the normal HUD buttons.\n\tupdate_hud_mode()\n",
    `
	if wager_match:

		wager_match = false

		var final_winner := str(data.get("winner", ""))
		var outcome := "void"

		if not final_winner.is_empty():
			outcome = "won" if final_winner == OnlineNetwork.player_id else "lost"

		var match_id := str(data.get("matchId", ""))

		# Let the player see the result first.
		await get_tree().create_timer(5.0).timeout

		nexus.return_to_nexuswager_match(outcome, match_id)
`);

fs.writeFileSync(file + ".backup", original);
fs.writeFileSync(file, code);
console.log(`Done. ${file} is updated; your old version is ${file}.backup`);
