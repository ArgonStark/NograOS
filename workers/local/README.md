# Local evidence extraction worker

This development worker processes a quoted order on the owner-operated machine. It reads a request and its original deadline from the Rust admission database in read-only mode. It calls a locally configured llama.cpp server on 127.0.0.1, one document at a time. Only a complete, validated batch is written to standard output. The excerpt check proves the text occurs in that source; a human or evaluator must still assess whether it supports the answer.

Start a local llama.cpp server with a compatible instruction model and a fixed alias. Create a fresh quote for the [example order](../../contracts/examples/order.json), then run the worker before the delivery deadline.

    cargo run --locked -p nogra-intake -- ./orders.sqlite3 contracts/examples/order.json
    python3 workers/local/extract.py ./orders.sqlite3 sample-001 --model nogra-local

Use a fresh order ID and a realistic window for each timed benchmark. Measure the model on the target hardware before quoting customers. A local demo run does not settle a payment or reserve production capacity.

To compare the admission estimate with an actual run, start the model server, build the intake CLI, and run the public two-document fixture:

    cargo build --locked -p nogra-intake
    python3 workers/local/benchmark.py --intake ./target/debug/nogra-intake --model nogra-local

Each invocation creates a separate temporary database. The JSON report includes worker wall time with the server already running, the returned rows, and a fixture-specific check for the opening time, weekday qualifier, supporting excerpt, and abstention on the unrelated poster. The command exits with status 1 when the worker or the fixture check fails.

### CPU measurement

[One measured run](benchmarks/i5-1135g7-qwen35-2b.json) on Debian 13 amd64 and an Intel Core i5-1135G7 took 3.326 seconds for two documents, including worker startup and validation. The admission estimate was 3 seconds. The worker quoted the opening hours from the notice and returned null for the unrelated poster. The server process peaked at 2,008,720 KiB resident memory. Model loading is outside the measured interval. This single observation covers the sample input at concurrency one.

The run used [llama.cpp b12969](https://github.com/ggml-org/llama.cpp/releases/tag/b12969) and the [pinned Qwen3.5-2B Q4_K_M weights](https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/tree/f6d5376be1edb4d416d56da11e5397a961aca8ae), SHA-256 `aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223`. The server used four CPU threads, 4096 context tokens, one slot, zero GPU layers, and reasoning disabled.

To claim one queued document through the worker's outbound connection, see the [private worker channel](../../runtime/private-worker.md).

### Check memory before starting the model

On the Linux amd64 worker, run the probe from the same cgroup in which the model will start. The CLI writes JSON and exits 0 when a single cold slot fits. A decline exits 1 and includes its reason.

    python3 workers/local/capacity.py

The Python function `measure()` returns the same report. It reads `MemAvailable` and walks the worker's cgroup v2 ancestry. At each level a finite `memory.high` or `memory.max` contributes the remaining bytes after `memory.current`, which includes usage by siblings at that level. Unreadable measurements, a partial hierarchy, and an unsupported platform decline the slot. [Kernel memory estimates](https://docs.kernel.org/filesystems/proc.html#meminfo) · [Cgroup v2 memory interface](https://docs.kernel.org/admin-guide/cgroup-v2.html#memory-interface-files)

The initial policy leaves 512 MiB of headroom after taking the lowest host or cgroup estimate. The pinned weights occupy 1,280,835,840 bytes. The 2,056,929,280-byte measured peak already includes resident weights, so the profile uses the larger of the two values. Eligibility describes current memory for that one-slot, 4096-token configuration. A running model, request latency, future memory pressure and the operator's availability window need separate checks. The probe reads local kernel files and prints no hostname, network address, cgroup name or process ID.

### Sequential batch timing

The same warm CPU profile processed eight orders at concurrency one. Each run used the public library-hours question. Documents alternated between its notice and poster, prefixed with `Branch R-N. ` for repetition R and document number N (both one-based). Each repetition ran the following batch sizes in order, through a fresh admission database and `extract.py`. Wall time includes starting the worker client and validating its output. The model was already loaded.

| Documents | First run (s) | Second run (s) | Earlier estimate (s) | Revised estimate (s) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 2.569 | 2.620 | 3 | 3 |
| 2 | 2.982 | 3.386 | 3 | 5 |
| 8 | 13.235 | 14.797 | 3 | 18 |
| 16 | 28.398 | 29.827 | 4 | 35 |

All 54 rows passed the fixture's answer and evidence checks. These observations cover short documents and short outputs on one warm model. Longer generations, model startup and queued work require separate measurements. The admission policy applies the per-document overhead and counts the question on each model call. [Admission policy](../../contracts/order-v1.md)

## Check an admitted order's context budget

On the worker with a local copy of the admissions database and the pinned model server running, run:

    python3 workers/local/context_fit.py orders.sqlite3 ORDER_ID --intake-bin ./target/release/nogra-intake --model nogra-local --port 8080

Build the validator with `cargo build --locked --release -p nogra-intake`. The command opens SQLite read-only, passes the exact stored request to `nogra-intake --validate-stdin`, and measures each document separately. It builds the same messages as inference, applies the server template on loopback, and tokenizes the rendered prompt with special-token parsing enabled and no additional BOS token. It reserves 256 output tokens for each 4096-token slot. A 3840-token prompt fits. A 3841-token prompt exceeds the budget. Long documents can fit.

Exit 0 means every document fits. Exit 1 reports an over-budget document. Exit 2 means the measurement is unknown. The output includes document positions and token counts, the SHA-256 of the UTF-8 bytes of the stored Rust request, a digest of the server profile and prompt configuration, and a digest binding both to the rendered prompts and measurements. Saved, approved orders can be rechecked after their admission deadline. The report measures the saved request independently of current eligibility. Offering capacity and accepting a payment are separate operations.

The check requires the configured model alias, one idle 4096-token slot, llama.cpp build b12969-74e7f4465, the measured Qwen chat template and reasoning format `none`. It reads model metadata before and after the batch. The operator supplies verified model weights when starting the server. The profile digest identifies the configuration observed over the local API. The check has a 30-second overall deadline and sends requests only to the loopback model server's metadata, template and tokenizer endpoints.

## Recall a personal terminal mission

Search the signed-in user's saved Agent Terminal missions from the command line or the interactive prompt.

```sh
nogra-agent recall "فضای خالی"
nogra-agent recall disk
```

At the `nogra>` prompt, enter `/recall فضای خالی`. Recall looks for a literal substring in the original request, status, detail or tool name. It supports Persian and other Unicode text, canonical Unicode equivalents and case-insensitive matches. Punctuation such as `%` and `_` is literal. Up to 20 matches appear in descending saved mission ID with their stored readings. For example, searching `disk` can find a Persian request that used the disk tool.

Recall opens the account's existing `$XDG_STATE_HOME/nograos/agent-terminal/missions.sqlite3` read-only. The default state directory is `~/.local/state`. It searches locally without starting a planner, collecting new measurements or creating a history file. An empty history and a search with no matches have separate messages.

## Private general text inference

An operator can allocate a dedicated loopback llama.cpp instance to general text generation. The supported runtime uses the operator-provisioned Qwen3.5-2B Q4_K_M weights and the `nogra-local` alias described above. Run from the repository root with a single JSON request on standard input.

```sh
printf '%s\n' '{"model":"nogra-local","prompt":"Reply with the single word READY.","max_output_tokens":16}' |
  python3 -m workers.local.services invoke text-inference
```

Use `--port PORT` to select the local model server. The prompt must be nonblank UTF-8 of at most 8192 bytes and the output budget must be an integer from 1 through 256. The CLI accepts at most 64 KiB of request JSON. It applies the actual chat template, checks that the prompt tokens plus the requested budget fit the 4096-token context, and has a 60-second deadline.

The response contains the exact assistant text, `stop` or `length`, the reported prompt/completion/total token counts and elapsed milliseconds on the worker. A `length` result consumed its output budget. The reported prompt count must match the independent tokenizer count. Recompute `output_sha256` over the UTF-8 text and `request_sha256` over the sorted-key UTF-8 JSON request with compact separators and unescaped Unicode. The model identifier names the configured weights; `profile_sha256` identifies the observed server configuration. The hashes provide integrity checks. Prompt content and generated text stay on the worker and its invoking process.

The text executor takes an exclusive, nonblocking per-user lock for the model port. The upgraded extraction work-loop holds a shared lock throughout enrollment, including while its model appears idle; direct local extraction and one-shot queue workers hold it during their work. Use the same OS account and local lock directory for clients of a given model instance. Before repurposing an older unenrolled server, drain outstanding capacity, reservations and jobs and park its other model clients, or provision a separate instance with its own compute resources. This command has no public admission, payment, or delivery route.

A single private Acer run returned 19 prompt tokens and 2 completion tokens in 306 ms. Its stored result preserves the empty reasoning tags emitted by this llama.cpp template. [Request, output, usage and independently checked weight hash](benchmarks/text-inference-acer.json)
## Run a supervised mission from the GNOME user session

The installed user socket `$XDG_RUNTIME_DIR/nogra-supervisor.sock` accepts one newline-terminated
UTF-8 JSON request per connection. The owner can create, inspect, resume and cancel missions using
the same RPC as the Shell. Each response contains either `result` or `error`. The user service
talks only to the loopback planner. File selection grants this mission the supplied text (up to
8 KiB). The original text is released at completion or cancellation. The private history retains
the user goal, tool measurements, validated summary and source excerpt.

    nogra-shell run 'Report free disk space and summarize my attached document.' --file ./notes.txt
    nogra-shell list
    nogra-shell get 1
    nogra-shell resume 1
    nogra-shell cancel 1
    nogra-shell recall 'disk space'

To restrict a mission to disk inspection and the attached document, grant each tool explicitly:

```sh
nogra-shell run 'Report disk space and summarize my note.' --allow-tool disk --allow-tool summary --file ./notes.txt
```

`create` and `run` accept repeated `--allow-tool` flags. The equivalent version 1 `create` RPC field is `"allow_tools":["disk","summary"]`. The mission snapshot stores the selected tools under `capabilities`. The planner may choose any subset of these tools. A request for an additional tool fails before any child executes. Omitting the list keeps the default memory and disk grants plus summary when a document is attached. An explicit empty RPC list grants no tools. Cancellation still stops further dispatch and discards late results.

Pass `{"version":1,"method":"create","goal":"Report free disk space"}` and then
`{"version":1,"method":"resume","mission_id":1}`, substituting the returned ID. Each child
carries its parent ID, role, single allowed capability, execution state and validated result.
The mission's deadline and zero external budget apply to every child. Local resource reads
and summaries can be retried after interruption. Revoking a mission blocks further dispatch and
discards late results. Use `/mission GOAL` in the interactive Agent Terminal for resource-only
missions. Model alias and port default to nogra-local and 8080 in the systemd user environment.

On Linux, Run / resume checks memory headroom and the owner model lock before planning and before each model-backed child. A measured shortage or busy slot defers the mission. The same run checks for recovery for up to 30 seconds from the start of the attempt and continues automatically when resources return. Timeline records the deferral reason and the recovery. Completed children keep their results. Cancellation or the original deadline still stops work. If the attempt's wait expires first, the owner can resume the saved mission before its deadline.

### Run typed steps with an owner grant

Create a named grant for a workspace, research, or market-scout plan. The grant records the allowed actions, call limit, and expiration. A workspace action additionally checks the real path against the owner's directory. The owner can revoke a grant while it is active. Revocation blocks subsequent calls. An action already dispatched can finish.

The example below grants workspace inspection only, runs it through the private supervisor socket, and returns the steps' outcomes. Replace `1` with the grant ID printed by `grant-create`.

```sh
nogra-shell grant-create lab-coder --action-name workspace.read --root "$PWD" --max-calls 2
python3 -c 'import json, os; print(json.dumps([{"action": "workspace.read", "params": {"path": os.getcwd()}}]))' |
  nogra-shell grant-run 1 -
nogra-shell grant-timeline 1
nogra-shell grant-revoke 1
```

Running a plan with `public.discover` or `public.wikipedia` can send its query to the named public service. The grant records child start, denial, completion, and revocation without retaining the query or result. Use `grant-get` to see the current profile and remaining calls. Use `grant-timeline --after SEQ` to page through its events. A grant ID identifies this CLI workflow and has its own timeline. Device missions created with `nogra-shell create` continue using their existing capability snapshots. The quote hook enforces a ceiling but the installed grant workflow has no supplier quote adapter or wallet signer.

### Run a saved mission when model resources are idle

In an installed Linux user session, the owner can arm one new or deferred mission at a time.
Sentinel checks the model slot and memory headroom through the local governor every 15 seconds
while the user service manager runs. Its scope is the mission's existing local disk, memory, or
attached-note grants and its original deadline. Enable it on the mission with the ID returned by `create`.

```sh
nogra-shell create 'Report free disk space.' --allow-tool disk --lifetime 900
nogra-shell sentinel-arm 1
nogra-shell sentinel-status 1
nogra-shell timeline 1
```

The saved goal and trigger survive a socket service restart. Timeline shows why Sentinel is waiting,
when it claims the mission, and whether the owner stops it. `nogra-shell cancel 1` revokes the existing
mission and stops further steps. An already started local call may take time to return. Manual `resume`
consumes an unclaimed trigger. After the trigger fires, an interrupted or still deferred mission
can be recovered with manual `resume` before the original deadline.

Use the same owner socket to list available local tools and inspect a project directory.

```sh
nogra-shell tools
nogra-shell workspace-inspect .
```

The version 1 `tools.list` RPC returns the same array used by `nogra-shell tools`.
Each descriptor carries its ID, integer version, role, scope, effect, description and legacy
`input` label. `input_fields` lists the exact required fields of its JSON input object.
`output_fields` describes the JSON result object (a trailing `?` marks an optional field).
`data_boundary` identifies the data class, execution destination and data sent there.
Mission planning sends the goal to the loopback planner. A child only gets its own inputs;
the attached document goes to the loopback model for summary. Child results live in the
owner's private SQLite history. Direct owner-tool results return over the owner socket.

`limits.wall_timeout_s: null` means the backend has no enforced end-to-end wall deadline.
For example, the sandbox reports a five-second **child** deadline and summary reports the
model socket's I/O timeout and requested output budget. A mission lifetime is checked at
state transitions. A listed tool can still report an unavailable backend at invocation.

Send `{"version":1,"method":"tools.list"}` to discover descriptors. Direct owner calls
can pin a descriptor version, e.g.
`{"version":1,"method":"workspace.inspect","tool_version":1,"path":"/tmp/project"}`.
RPC-v1 mission grants and unversioned direct calls refer to descriptor v1. The guard checks
the mission scope and owner grant before planning and on resumed children. Owner-only IDs,
unrecognized versions and extra tool arguments are rejected.

`workspace.inspect` accepts
an explicit absolute path to the project root and returns its top-level project markers,
ecosystems and whether Git metadata is present. It checks fixed filenames without reading
file contents or following marker symlinks. It grants no permissions to child agents.

### Search the HOL service registry

On the installed desktop, send an explicit public search term from the private owner shell:

```sh
nogra-shell discover-service 'evidence extraction'
```

The `service.discover` socket method accepts one `query` field. The installed Node helper makes one anonymous HTTPS GET to the HOL Registry Broker. It rejects redirects, limits the response to 2 MiB and uses a 15-second request deadline. The handler sets an 18-second process deadline. The first page yields up to five unique UAIDs in registry order.

A `listed` report labels the shortlist `registry_advertised`. Capabilities, protocol endpoints and payment metadata are the listings’ claims; endpoint reachability, service availability and pricing require separate evidence. An `empty` report carries an empty list. An `unavailable` report has a null shortlist, a reason and CLI exit 1. Only the explicit query is sent; mission history, goals, documents and wallet data are outside this method. The tool list identifies this read as owner-scoped. [HOL search API](https://hol.org/docs/registry-broker/search/)

### Find Wikipedia sources

In the owner’s session, send a public search term from Nogra Shell.

```sh
nogra-shell search-wikipedia 'GNOME desktop environment'
```

The owner socket accepts one explicit query up to 200 UTF-8 bytes. The helper sends it in one anonymous HTTPS GET to English Wikipedia, rejects redirects and limits the response to 64 KiB with an eight-second process deadline. A `listed` report gives up to five article titles and page-ID links. An `empty` report has no matches. An `unavailable` report gives a reason and exits with status 1. The command searches on demand and returns links for the owner to open. Only the query is sent. [MediaWiki Search API](https://www.mediawiki.org/wiki/API:Search) · [Wikimedia User-Agent policy](https://foundation.wikimedia.org/wiki/Policy:User-Agent_policy)

### Remember a local model for the installed desktop

In the owner's login session, supply the existing GGUF path **as passed to llama-server**,
the server alias and its loopback port. For the measured profile:

```sh
nogra-shell configure-model "$gguf" --alias nogra-local --port "$model_port"
nogra-shell model-status
```

Configuration checks the existing file against the pinned benchmark digest and saves its
assignments atomically in `$XDG_CONFIG_HOME/nograos/model.env` (normally
`~/.config/nograos/model.env`, mode 0600). A socket-activated user handler reads this
optional file before each request. The selection survives logout and reboot on an installed
system with a persistent home. Before setup, the usual user-service environment and defaults
apply. To revert to them, move the dedicated file aside. A socket or desktop restart is
unnecessary when changing the file. A custom XDG configuration home must match the one
used by the systemd user manager.

Add `--context 4096` or `--context 8192` to require that measured context on the selected localhost port. The default `auto` checks the slot already running there. Configuration uses existing weights and leaves model startup with the owner.

The owner provisions and starts the loopback server separately and arranges its startup
at login if needed. Saving its configuration neither starts the server nor downloads weights.
On the desktop, request `model.status` from the owner socket on demand: checking readiness
verifies the GGUF digest. A missing file reports `weights_missing`; an incompatible digest
reports `weights_mismatch`. An unreachable endpoint reports unavailable, with null context.
The shell and GNOME consume the same status response.

To exercise user-service restart on Linux, set `NOGRA_CONTINUITY_SMOKE=1` and
`NOGRA_AGENT_GGUF` (and `NOGRA_AGENT_MODEL_PORT` when needed), then run
`python3 -B -m unittest discover -s workers/local -p test_model_continuity.py`.
This optional test uses a unique transient user service, a temporary configuration and private
socket, and one real local disk mission.

### Review a draft with a local and external model

Open **Mission Control → Core → External collaborators**. Choose Anthropic, OpenAI or OpenRouter and enter a model ID. Set the outbound request byte ceiling and the model's output token limit. **Save provider** stores those settings in your private NograOS configuration. The API key can be entered in the masked field for one review or read from GNOME Keyring when the field is empty. Install `libsecret-tools` if you want to configure the optional keyring from a terminal.

Enter a brief and draft with the local model. The window shows the exact request, destination, byte count and SHA-256. After you approve that request, the external reviewer returns a text critique and the local model produces a revision. The draft, critique, revision and provider-reported token usage are saved privately with one collaboration mission ID. Each authorization sends at most one external request. The collaboration can offer ideas about market or treasury work, and that text has no capability to issue orders, sign or broadcast transactions.

You can configure an external A2A 1.0 text reviewer instead. Discover agents with `nogra-shell discover-service "agent category"`, verify the chosen agent supports text review and enter its exact public JSON-RPC HTTPS endpoint. NograOS sends the approved text to that endpoint without any model-provider key. It accepts completed text replies and does not follow links or URLs supplied in replies.

From a terminal, configure and run the same workflow. The terminal asks for the printed SHA-256 before sending.

```sh
nogra-review configure anthropic MODEL_ID --max-input-bytes 16384 --max-output-tokens 1024
nogra-review run 'Compare two execution plans and suggest a smaller first step.'
```

The provider protocols are [Anthropic Messages](https://platform.claude.com/docs/en/api/messages), [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat), [OpenRouter Chat Completions](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request) and [A2A 1.0](https://a2a-protocol.org/latest/specification/).

### Read model readiness and saved mission checkpoints

GNOME clients and the shell use the owner socket for both reads. To check a configured
model and search mission goals, run:

```sh
nogra-shell model-status --output-tokens 256
nogra-shell model-status --context auto --prompt-tokens 4500
nogra-shell memory-search 'maintenance review'
```

The version 1 `model.status` RPC accepts the optional integer `output_tokens` (1–256,
default 256), numeric `prompt_tokens` and `context` (`auto`, `4096` or `8192`). It checks the existing pinned GGUF, loopback model profile, observed idle slot,
reservation lock and host/cgroup headroom for the probing process. Configure
`NOGRA_AGENT_GGUF` and optionally `NOGRA_AGENT_MODEL_PORT` in the user service environment.
A ready result carries `model_id`, `profile_sha256`, `ready_slots`, `context_tokens`,
`reserved_output_tokens` and `max_prompt_tokens`. With a measured 4096-token slot and a
256-token reserve the prompt ceiling is 3840. The probe performs no inference. It checks
availability on demand and releases the slot check immediately. It does not measure a
mission's actual token use. When unavailable the context, prompt ceiling and ready-slot
count are null; `reason` identifies the failed check (CLI exit 1). The optional `memory`
object retains byte quantities from the capacity probe, including measured host availability
and the benchmark's required bytes.

In **Model & Memory**, select a context or use the owner's setting and enter a measured prompt count. The check reports profiles that cannot fit the prompt plus output reserve. Auto detects the context of the configured server. The larger Acer profile used about 2.10 GiB peak RSS across the tests. It processed a 7,893-token test prompt in 108.5 seconds on two CPU threads. The structured runner allows up to 140 seconds for each 8K model request. The Governor uses the selected profile's memory requirement. The owner socket waits longer than the systemd mission service, whose six-minute limit covers planning, summary and resource waiting. The public inference worker keeps its existing 4K profile.

### Search and forget owner checkpoints

`nogra-shell memory-search QUERY` uses the private owner socket and reads SQLite in one
snapshot. The default `owner` view includes private and explicitly task-scoped history.
`--scope private` limits retrieval to private records, including legacy history. To enable
one mission's task view, the owner selects `--memory-scope task` at creation:

```sh
nogra-shell create 'Check storage' --allow-tool disk --memory-scope task
# Use the ID returned by create in place of 12.
nogra-shell memory-search 'storage' --scope task --mission-id 12
```

```json
{"version":1,"method":"memory.search","query":"storage","scope":"task","mission_id":12}
```

A task view consults only the explicitly opted-in supervisor ID. It closes on cancellation
or deadline expiry. An unknown ID and a private mission both report that task memory is
unavailable. The owner can still inspect historical checkpoints. Sources are `supervisor`
and `agent_terminal`; their numeric IDs can overlap. Terminal records are private. This
interface uses the local OS owner's authorization; agents, the model and public workers do
not receive this socket or a new memory tool. A workspace path can be reused and this
schema has no persistent project identity or membership. Supporting a shared project view
requires an owner-selected stable ID and a server-verified membership binding.

Search accepts up to 512 UTF-8 bytes and returns at most 20 records, newest first. It
filters the source and scope before matching. Indexed supervisor goals use a quoted FTS5
phrase; old, missing or mismatched index rows use a case-folded literal search of the
stored goal. Persian queries also use literal matching after folding Arabic yeh/kaf and
mapping half-spaces to word spaces. The response preserves the original writing. Legacy
terminal requests use the same normalized literal search. Each result names `source`,
`mission_id`, `memory_scope`, `matched_field`, and `match_reason` (`normalized_literal` or
`fts_phrase`), and returns the status, creation time and checkpoint. The checkpoint holds
the last event sequence and ordered child readings. Attachments are outside the search;
a stored summary can include an excerpt and belongs in the owner's session.

`nogra-shell memory-forget SOURCE MISSION_ID` sends `memory.forget` with `source` and
`mission_id`. It clears one finished checkpoint's goal, document, error, readings, saved
workspace proposal, task sharing and FTS entry in one transaction. Retry is idempotent.
Finish or cancel a resumable supervisor mission first. Numeric IDs, terminal status, tool
grants, deadlines and transition audit survive. A private terminal checkpoint with the same
number is separate. This is logical erasure in the active SQLite database. An already-open
read snapshot, database backups, freed pages, external copies and model caches have their
own retention lifetimes. Memory text does not feed back into Guard grants or budgets.
A future cross-agent reader would need an authenticated agent identity bound to a mission.
Expiring preferences, user-defined retention across backups, embeddings and prompt-token
budgeting require their own lifecycle and acceptance tests.

Run the fixture suite with `python3 -B -m unittest discover -s workers/local`.
On the configured Linux owner host, set `NOGRA_MODEL_STATUS_SMOKE=1` to include the actual
loopback profile and disconnected-port shell checks.

### Select a local model context

From the repository root on x86-64 Linux, use the same user and resource limits as the local model. Supply the absolute path passed to `llama-server -m`. The command probes its loopback port and prints one JSON object. The first example checks the full measured extraction budget. The second explicitly requests the measured 4K context with a smaller output reserve.

```sh
python3 workers/local/model_context.py --gguf "$MODEL_GGUF" --port 8080 --context auto --prompt-tokens 3840
python3 workers/local/model_context.py --gguf "$MODEL_GGUF" --port 8080 --context 4096 --prompt-tokens 4000 --output-tokens 96
```

Exit 0 selects a budget for this observation. Exit 1 gives an unavailable reason and a null selection. Exit 2 indicates invalid arguments. The measured contexts are 4096 and 8192. An explicit larger size returns `context_not_benchmarked`. The probe checks the on-disk GGUF digest, current server profile and idle slot, the NograOS worker lock and the measured RAM allowance including cgroup limits. Reading the weights takes up to their recorded size in 1 MiB chunks. The availability check has a 30-second deadline. Treat the model file as immutable while serving.

Supply the count for the fully templated prompt, or omit it to inspect the available budget. Start inference through the usual worker entry point, which checks its slot and input again. This report does not reserve a slot or update the server.

## Standalone CSV summary smoke

Run the [local worker manifest](../../contracts/csv-summary.service.json) from the repository root on Linux with Python 3.9 or later. The shell feeds the sample into stdin. The worker takes no file or endpoint arguments and returns a typed result to its caller on stdout.

```sh
python3 -B -m workers.local.csv_summary < contracts/examples/observations.csv
python3 -B -m unittest -v workers.local.test_csv_summary workers.local.test_services
```

The sample returns `{"version": 1, "service_id": "csv-summary", "headers": ["record_id", "amount", "note"], "column_count": 3, "row_count": 2}`. Headers preserve input order. Data cell values are omitted.

The worker accepts at most 64 KiB of UTF-8 CSV, with an optional BOM, up to 500 records beyond the header, 32 columns and 128 UTF-8 bytes per header. It allows one second of wall time for reading stdin and validating the CSV. Exit 2 indicates invalid arguments, malformed input or a size limit. Exit 124 indicates timeout. Exit 1 indicates an input error. A failed invocation emits no result.

This smoke exercises the worker through a local process pipe. The marketplace's buyer result route requires a supported admission, a settled delivery link and the matching reader capability.

The [loopback CSV demo](../../contracts/csv-private-delivery.md) exercises buyer-bound result delivery with a separate local database.

## Standalone JSON normalization

On Linux with Python 3.9 or later and libseccomp, run `python3 -B -m workers.local.services invoke json-normalize` and supply one small UTF-8 JSON document on stdin. The worker returns a typed validation result or canonical JSON with its SHA-256. The [JSON manifest, sample and private delivery guide](../../contracts/json-private-delivery.md) cover the limits, sample, and buyer-bound result recovery.

### Run an isolated Python project test

On x86-64 Debian with Bubblewrap, unprivileged user namespaces and libseccomp, run from the repository root:

```sh
project=$(mktemp -d /tmp/nogra-project.XXXXXXXX)
cp workers/local/examples/isolated-python/*.py "$project/"
nogra-shell workspace-test "$project"
```

The runner accepts one operator-owned directory directly under `/tmp`. It snapshots visible top-level regular `.py` files and runs the fixed unittest target `test_project.py`. The sample profile permits 128 directory entries and 1 MiB of Python source. Keep private data outside the supplied Python sources. The isolated process receives a read-only project, selected system Python runtime files, and an 8 MiB writable temporary filesystem. A syscall allowlist prevents network connections and new processes. The time limit is five seconds and combined output is capped at 16 KiB.

The CLI and Python function `run(project)` return `{outcome, exit, output}`. Exit codes are 0 for passed tests, 1 for failed tests, 2 for an unavailable sandbox, 3 for timeout, 4 for excess output, 5 for invalid or empty projects, and 6 for abnormal execution. An unavailable backend ends the request. The installed `nogra-shell workspace-test DIR` command sends `{"version":1,"method":"workspace.test","path":"/tmp/your-project"}` to the owner's mode-0600 Unix socket. It prints the runner result and returns its exit code. The tool list identifies this explicit owner action with `scope: "owner"` and `effect: "execute"`. The mission planner has its own read-only tool list. For a standalone invocation from the source checkout, use `python3 workers/local/workspace_unittest.py "$project"`. Treat test output as untrusted project text.

### Review a Python change before testing it

`workspace_change.py` accepts a complete UTF-8 replacement on stdin for one existing top-level Python file. Use the same private project under `/tmp` as the unittest runner. For example, to correct an off-by-one error in `project.py`, enter the corrected source in a file outside the temporary project, then preview it:

```sh
base=$(sha256sum "$project/project.py" | cut -d' ' -f1)
python3 workers/local/workspace_change.py preview "$project" project.py --base-sha256 "$base" < corrected.py
```

Read the returned unified diff. To approve it, pass its exact `proposal_sha256` with the same project, base SHA and replacement:

```sh
python3 workers/local/workspace_change.py apply "$project" project.py --base-sha256 "$base" --approve "$reviewed_proposal_sha256" < corrected.py
```

Run `nogra-shell workspace-test` with the newly returned `workspace` path. Apply snapshots the runner's eligible Python sources again and checks the directory, filenames, original contents and replacement against the approved digest. It replaces the target atomically in that private copy. The source project and its Git metadata stay untouched. Each successful apply yields a fresh disposable workspace for the owner. Each source version under review is limited to 64 KiB and 2,048 lines.

### Ask the local model for a workspace edit

The owner can request a proposed change to one explicitly selected file over the private mission socket. Configure the handler's `NOGRA_AGENT_GGUF` with the absolute path passed to the loopback llama.cpp server and, if needed, set `NOGRA_AGENT_MODEL_PORT` (default 8080). The handler verifies the Qwen weights and benchmarked profile with the context selector, requires an available exclusive slot, and measures the formatted input with 256 tokens reserved for the response.

```sh
nogra-shell workspace-suggest "$project" project.py 'Correct the off-by-one error in total.' > suggestion.json
```

Save the JSON outside the temporary project. Only the selected filename, its source and the owner's goal enter the local model prompt. The helper also hashes the project's eligible source files locally to detect changes during generation. The result includes the complete proposed replacement, unified diff, base SHA and proposal SHA. Read the diff, including any newline changes. Use the existing approval command above only after reviewing the proposal. To preserve the returned replacement byte-for-byte, `jq -j '.replacement' suggestion.json` writes it to standard output without appending a newline. On an installed system the approval helper is at `/usr/local/lib/nogra/workspace_change.py`.

An unavailable model, conflicting workspace snapshot, over-budget prompt, unfinished response, invalid Python or unchanged replacement ends the request. Suggestion generation has no apply or test step. The owner chooses whether to approve and test a new copy.

### Verify a proposed fix in a disposable Python workspace

Start a coding mission from the private owner shell. The directory uses the existing sandbox
profile (an owner-controlled direct child of `/tmp` with top-level Python sources and
`test_project.py`). Select a source basename and describe the desired change.

```sh
nogra-shell workspace-fix /tmp/my-example project.py 'Make total return the sum without the extra one.'
nogra-shell workspace-fix-get 1
nogra-shell workspace-fix-resume 1 --approve "$proposal_sha256"
nogra-shell timeline 1
```

Substitute the returned mission ID. Read the unified diff and original file hash before
setting `proposal_sha256` to the exact proposal SHA. The installed model uses the same pinned loopback profile
as `workspace-suggest`. The ID is printed as soon as the private mission is created. A
prepared proposal is reusable after restarting the shell, within the mission lifetime.
For a model that was unavailable, retry preparation with `workspace-fix-resume ID`.

Approval binds the selected directory, all eligible filenames and contents, and the replacement
bytes. The first sandbox tests the original snapshot; the second tests a separate snapshot with
the proposed change. Both report the runner's typed outcome, exit code and bounded output.
Read both reports: a passing candidate establishes red-to-green only when the original checks
failed and the test itself was unchanged. Each snapshot uses the existing five-second child
limit, 16 KiB output limit and local Bubblewrap isolation.

The private report keeps the diff and results under the same ID. The timeline carries stage
names and timestamps. A completed comparison is replayable without executing again. An
unavailable sandbox, timeout or output limit leaves a typed report; retry the same reviewed
proposal once the condition clears. Use `nogra-shell cancel ID` to revoke the mission.
For another edit, create another mission. Applying a change to the original project remains
a separate owner action.

The offline fixture suite is `python3 -B -m unittest discover -s workers/local -p test_workspace_fix.py`.
On a Linux host with the measured loopback model, set `NOGRA_AGENT_GGUF` to its configured
file and `NOGRA_FIX_MODEL_SMOKE=1` to include the real-model owner-socket comparison.

### Inspect a supervised mission's model budget

`nogra-shell mission-budget ID` calls the private read-only RPC
`{"version":1,"method":"mission.budget","mission_id":1}`. It returns `mission_id` and the
latest observation for each attempted model stage, `mission_plan` or `summary`. Histories
created before budget recording have an empty `stages` list until a model call is attempted.
A retry replaces the report for the stage it rechecks. Completed child checkpoints are retained.

With the configured pinned GGUF and alias, the handler takes the same exclusive loopback slot
used by local inference. It checks the weights, live profile and memory headroom. It includes
the exact response schema in the system message, applies the pinned chat template with thinking
disabled and tokenizes the full rendered prompt. The schema also constrains decoding. The
`fits` decision requires `prompt_tokens + reserved_output_tokens <= context_tokens`.
The measured profile has 4096 context tokens and these calls reserve 256 for output.
`usage_verified` means the returned prompt count matched the preflight and the completed
output stayed within the reserve.

An oversize request records `exceeds` and skips generation. A missing/busy profile, measurement
timeout or mismatched usage records `unavailable` with its reason. An inference I/O timeout
keeps the measured `fits` decision with reason `inference_timeout` and null completion tokens.
Fitting the context window alone does not establish completion within the server's I/O timeout. The RPC keeps counts, decision,
reason, the verified model ID and profile hash, and measured allocatable vs required bytes when available; it omits prompts, source excerpts and token IDs. Legacy
unconfigured/custom-alias calls retain their prior behavior and report `unmeasured`.
The manifest grants, saved attachments and exact-evidence check still govern a summary.
The budget path does not retrieve other missions or truncate an owner's source.

To run the on-host acceptance, configure the pinned model and set `NOGRA_MISSION_CONTEXT_SMOKE=1`,
then run `python3 -B -m unittest discover -s workers/local -p test_mission_context.py`.
The opt-in test uses private temporary state and checks real token usage and the capacity boundary.
