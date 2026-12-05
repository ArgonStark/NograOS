"""Read local Linux memory headroom and the existing owner model lock."""
import os
from pathlib import Path
import platform

import capacity
import extract


WAIT_SECONDS = 30
POLL_SECONDS = 0.5


def wait_reason(proc=Path("/proc"), mount=Path(capacity.CGROUP_MOUNT)):
    if platform.system() != "Linux":
        return None

    # The measured model already has a cold-start memory policy. Unmeasured
    # model configurations still leave the same Linux OS headroom.
    if os.environ.get("NOGRA_AGENT_GGUF") and os.environ.get("NOGRA_AGENT_MODEL", "nogra-local") == "nogra-local":
        reason = capacity.measure(proc, mount)["reason"]
        if reason in ("insufficient_host_memory", "insufficient_cgroup_memory"):
            return reason
    else:
        try:
            _, available = capacity.host_memory(proc)
            slack = capacity.cgroup_headroom(proc, mount)
            if slack is not None and slack < available:
                if slack < capacity.OS_HEADROOM_BYTES:
                    return "insufficient_cgroup_memory"
            elif available < capacity.OS_HEADROOM_BYTES:
                return "insufficient_host_memory"
        except (OSError, UnicodeError, capacity.UnknownCapacity):
            # The normal model call owns the unknown-capacity diagnosis.
            pass

    try:
        port = int(os.environ.get("NOGRA_AGENT_MODEL_PORT", "8080"))
    except ValueError:
        return None
    if 1 <= port <= 65535:
        try:
            with extract.model_slot(port, exclusive=True):
                pass
        except extract.ModelSlotBusy:
            return "model_slot_busy"
    return None
