# Hermes Feishu for Paseo

Use the existing Feishu conversation in Paseo. A standard send guides the
active turn or starts a turn when idle. Cmd+Enter queues a subsequent turn.
On mobile, long-press Send to queue. The reply goes to the bound Feishu
conversation unless you enable **Only show in Paseo**.

A private turn runs in a separate, tool-free Hermes session. Its model can
reference the recent public transcript. Its input and output are shown in the
same Paseo workspace and are never added to the public Hermes transcript. The
gateway admits each input to one route, and the bridge saves that route with
each queued input so changes to the switch do not move queued work.

## Host setup

Install this directory as a Paseo directory plugin on the host that runs Hermes.
The plugin, reader, and enrollment process run under the same service account.
The reply composer requires the corresponding Paseo app build.

1. Check and apply `hermes-gateway.patch` in the Hermes source tree with
   `patch --dry-run --fuzz=0 -p1 < /path/to/hermes-gateway.patch` and
   `patch --fuzz=0 -p1 < /path/to/hermes-gateway.patch`. Check that the patch matches your installed
   gateway version. Recheck the code and repeat the isolated
   delivery test after updating Hermes. Restart that gateway once its active
   turns have finished.
2. Put `read-hermes.py`, `reply_turns.py`, `feishu_activity.py`, and
   `feishu_titles.py` in `~/.local/share/paseo-hermes-feishu/`. The executable
   `read-hermes` beside them runs `read-hermes.py` with the installed Hermes
   Python interpreter. Reuse the profile's built-in `openai-codex` model
   configuration for the private route.
3. Run `read-hermes` and `sync.mjs`. Set `PASEO_SYNC_URL` to the Paseo
   WebSocket endpoint, `PASEO_CLIENT_MODULE` to the installed Paseo client's
   `daemon-client.js`, and `PASEO_PASSWORD` through the service environment if
   required. Set `PASEO_HERMES_AUTO_RESTORE_SINCE` to an ISO timestamp to enable
   restoration on new Feishu messages. Reload the directory plugin after
   replacing its source.
4. Keep `~/.local/state/paseo-hermes-feishu/` private. It contains transcripts,
   private session bindings, and durable queue receipts. Preserve it across
   service restarts.

Validate with an isolated Hermes profile and a Feishu adapter that records
delivery locally. Test a group topic, a private message queued behind a public
turn, and a later public request whose model input contains no private text.
