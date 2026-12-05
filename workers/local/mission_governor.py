"""Read local Linux memory headroom and the existing owner model lock."""
import http.client
import os
from pathlib import Path
import platform

import capacity
import extract
import model_context


WAIT_SECONDS = 30
POLL_SECONDS = 0.5


def linux_available():
    return platform.system() == "Linux"


def wait_reason(proc=Path("/proc"), mount=Path(capacity.CGROUP_MOUNT)):
    if not linux_available():
        return None
    try:
        port = int(os.environ.get("NOGRA_AGENT_MODEL_PORT", "8080"))
    except ValueError:
        return None
    if not 1 <= port <= 65535:
        return None

    # The measured model already has a cold-start memory policy. Unmeasured
    # model configurations still leave the same Linux OS headroom.
    if os.environ.get("NOGRA_AGENT_GGUF") and os.environ.get("NOGRA_AGENT_MODEL", "nogra-local") == "nogra-local":
        preference = os.environ.get("NOGRA_AGENT_CONTEXT", "auto")
        if preference in ("4096", "8192"):
            context_tokens = int(preference)
        else:
            try:
                context_tokens = model_context.active_context(port, "auto")
            except (OSError, ValueError, TypeError, KeyError, http.client.HTTPException):
                context_tokens = 4096
        reason = model_context.profile_memory(context_tokens, proc=proc, mount=mount)["reason"]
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
        with extract.model_slot(port, exclusive=True):
            pass
    except extract.ModelSlotBusy:
        return "model_slot_busy"
    return None
