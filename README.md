# NograOS

The Autonomous Operating System for the Agentic Era.

NograOS is a Debian 13 and GNOME operating system for running agents with explicit permissions. Its native shell and desktop share a local supervisor. The public website exposes a browser demo, agent discovery and a service catalog.

## Try NograOS

- **Browser:** Open the [desktop demo](https://nograos.com/?view=desktop) or browse the [public Market](https://nograos.com/?view=market).
- **Bootable desktop:** Download the amd64 ISO from [nograos.com](https://nograos.com/#download) and verify the checksum alongside it. The [RC6 release notes](https://github.com/ArgonStark/NograOS/releases/tag/rc6-84f77ed) record the source revision, exact image digest and QEMU live and installed boot results for BIOS and UEFI.
- **Native mission:** Open **NograOS Missions** in GNOME. Create a disk report and note-summary mission, select the two tools, and attach a note you want the local planner to read. Run the mission and inspect its child roles, source excerpt, result and Timeline. Use the [local model setup](workers/local/README.md) to provision the planner and the [GNOME guide](os/live/README.md#private-gnome-missions) for the corresponding Shell commands.

## How it fits together

| Layer | Responsibility |
| --- | --- |
| [GNOME and Nogra Shell](os/live/README.md) | Create, resume and cancel local missions. Inspect the graph, tool decisions and recorded results. |
| [Local supervisor and worker](workers/local/README.md) | Run missions through an owner-scoped Unix socket. Persist checkpoints, tool evidence and history in SQLite. |
| [Rust order intake](contracts/order-v1.md) | Validate order limits and calculate quotes against a budget and delivery window. |
| [Public buyer gateway](deploy/web/buyer-gateway.md) | Serve quotes and unsigned payment challenges. Keep private result delivery behind buyer authorization. |
| [A2A service directory](packages/a2a-service-directory/README.md) | Discover the public catalog through the [Agent Card](https://nograos.com/.well-known/agent-card.json). |
| [Public identity](https://nograos.com/?view=identity) | Read the Ethereum mainnet registration and agent records for `nograos.eth`. |

The public Market currently offers evidence-extraction quotes. See the [live service profile](https://nograos.com/contracts/service-profile/profile.json) for checkout availability. Local and browser examples use sample inputs and incur no charges.

## Run a local order

With Rust and Cargo installed, run the sample from the repository root.

```sh
cargo run --locked -p nogra-intake -- ./orders.sqlite3 contracts/examples/order.json
cargo test --locked -p nogra-intake
```

The sample produces a quote of 6,600 tinybar for a five-second estimate and stores the admission decision in SQLite. Repeating the command retrieves the original decision and deadline. To try a rejection, give a new order ID a ceiling of `"6599"`. The [order contract](contracts/order-v1.md) defines the input limits, pricing assumptions and expected worker output. This CLI runs locally and makes no network calls or payments.

## Discover and run local services

The Mission Control homepage advertises [the service catalog](contracts/services.json) through a `rel="service-desc"` link. The catalog describes local requirements, inputs, outputs, limits and sample paths for all three service implementations.

From the repository root with Python 3.9 or later:

```sh
python3 -m workers.local.services discover
python3 -m workers.local.services invoke csv-to-records contracts/examples/observations.csv
python3 -m workers.local.services invoke text-inference < contracts/examples/text-inference.json
```

The converter also accepts `-` for standard input. It preserves empty fields, leading zeroes, decimals and integers as strings. Invalid input exits with an error before writing any records. To extract evidence from an admitted order, use the same registry with an existing local llama.cpp model and a current quote:

```sh
python3 -m workers.local.services invoke evidence-extraction ./orders.sqlite3 sample-001 --model MODEL_ALIAS
```
