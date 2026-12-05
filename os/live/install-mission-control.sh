#!/bin/sh
set -eu

if [ "$#" -ne 3 ]; then
    echo "Usage: $0 SOURCE_ROOT INCLUDES_CHROOT WEB_DIST" >&2
    exit 2
fi
src=$1
root=$2
dist=$3
umask 022
test -s "$dist/index.html"
test -d "$dist/assets"
lib=$root/usr/local/lib/nogra
web=$root/usr/share/nogra/mission-control
units=$root/etc/systemd/system
apps=$root/usr/share/applications
mkdir -p "$lib" "$web" "$units/multi-user.target.wants" "$apps"
python3 "$src/os/live/stage-web-dist.py" "$src" "$dist" "$web"
install -m 755 "$src/runtime/local_tool.py" "$lib/local_tool.py"
install -m 644 "$src/runtime/public-contract-files.json" "$lib/public-contract-files.json"
install -m 644 "$src/runtime/serve.py" "$lib/serve.py"
install -m 644 "$src/runtime/context_channel.py" "$lib/context_channel.py"
install -m 644 "$src/os/live/desktop_quote.py" "$lib/desktop_quote.py"
install -m 644 "$src/os/live/mission-control-ready.py" "$lib/mission-control-ready.py"
install -m 644 "$src/os/live/first_boot.py" "$lib/first_boot.py"
install -m 644 "$src/os/live/model_memory_view.py" "$lib/model_memory_view.py"
install -m 644 "$src/os/live/external_collaboration_view.py" "$lib/external_collaboration_view.py"
install -m 644 "$src/os/live/native_routes.py" "$src/os/live/wallet_view.py" "$src/os/live/treasury_view.py" "$src/os/live/leader-treasury-observation.mjs" "$src/os/live/ens_registration_view.py" "$src/os/live/native_style.py" "$src/os/live/native-ui.css" "$lib/"
install -m 644 "$src/packages/provider-discovery/samples/nograos-eth-proof.json" "$lib/identity-proof.json"
install -d "$lib/branding"
install -m 644 "$src/os/live/branding/nogra-os.svg" "$lib/branding/"
install -m 755 "$src/os/live/mission_view.py" "$lib/mission_view.py"
install -m 644 "$src/os/live/nogra-mission-control.desktop" "$apps/"
install -m 644 "$src/os/live/nogra-new-mission.desktop" "$apps/"
install -m 644 "$src/os/live/nogra-first-boot.desktop" "$src/os/live/nogra-mission-view.desktop" \
    "$src/os/live/org.nograos.Wallet.desktop" "$apps/"
install -m 644 "$src/os/live/nogra-mission-control.service" "$units/"
ln -sf ../nogra-mission-control.service "$units/multi-user.target.wants/nogra-mission-control.service"
install -m 755 "$src/workers/local/agent_terminal.py" "$lib/agent_terminal.py"
install -m 644 "$src/workers/local/capacity.py" "$lib/capacity.py"
mkdir -p "$root/usr/local/bin"
ln -sf ../lib/nogra/agent_terminal.py "$root/usr/local/bin/nogra-agent"
install -m 644 "$src/os/live/nogra-agent-terminal.desktop" "$apps/"
install -m 644 "$src/workers/local/extract.py" "$lib/extract.py"
install -m 644 "$src/workers/local/hol_search.py" "$lib/hol_search.py"
install -m 644 "$src/workers/local/wikipedia_search.py" "$lib/wikipedia_search.py"
install -m 644 "$src/workers/local/mission_memory.py" "$lib/mission_memory.py"
install -m 644 "$src/workers/local/supervisor.py" "$lib/supervisor.py"
install -m 644 "$src/workers/local/workspace_info.py" "$lib/workspace_info.py"
install -m 644 "$src/workers/local/workspace_unittest.py" "$lib/workspace_unittest.py"
install -m 644 "$src/workers/local/workspace_test_driver.py" "$lib/workspace_test_driver.py"
for module in mission_context mission_governor workspace_fix workspace_suggest workspace_change context_fit model_context capability_grants; do
    install -m 644 "$src/workers/local/$module.py" "$lib/$module.py"
done
install -m 755 "$src/workers/local/external_review.py" "$lib/external_review.py"
install -m 644 "$src/workers/local/external_a2a.py" "$lib/external_a2a.py"
ln -sf ../lib/nogra/external_review.py "$root/usr/local/bin/nogra-review"
install -d "$lib/benchmarks"
install -m 644 "$src/workers/local/benchmarks/text-inference-acer.json" "$lib/benchmarks/"
install -m 644 "$src/workers/local/benchmarks/model-context-8192-acer.json" "$lib/benchmarks/"
install -m 755 "$src/workers/local/mission_rpc.py" "$lib/mission_rpc.py"
install -m 644 "$src/workers/local/mission_view_client.py" "$lib/mission_view_client.py"
ln -sf ../lib/nogra/mission_rpc.py "$root/usr/local/bin/nogra-shell"
ln -sf ../lib/nogra/mission_view.py "$root/usr/local/bin/nogra-missions"
userunits=$root/etc/systemd/user
mkdir -p "$userunits/sockets.target.wants"
install -m 644 "$src/os/live/nogra-supervisor.socket" "$src/os/live/nogra-supervisor@.service" "$userunits/"
ln -sf ../nogra-supervisor.socket "$userunits/sockets.target.wants/nogra-supervisor.socket"
install -d "$userunits/timers.target.wants"
install -m 644 "$src/os/live/nogra-sentinel.service" "$src/os/live/nogra-sentinel.timer" "$userunits/"
ln -sf ../nogra-sentinel.timer "$userunits/timers.target.wants/nogra-sentinel.timer"
