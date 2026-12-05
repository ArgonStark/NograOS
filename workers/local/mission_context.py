"""Measure and enforce the pinned owner's structured planner/summary prompt under one model slot."""
import http.client
import json
import os
import stat
from pathlib import Path

import agent_terminal as terminal
import context_fit
import extract
import model_context


class Stopped(ValueError):
    """An explicit budget refusal or revoked/expired mission."""


def reply(instructions, text, schema, stage, record):
    reserve = terminal.MODEL_OUTPUT_TOKENS
    report = {'decision':'unavailable', 'reason':'measurement_started', 'model_id':None, 'profile_sha256':None,
              'context_tokens':None, 'prompt_tokens':None, 'reserved_output_tokens':reserve, 'completion_tokens':None,
              'allocatable_bytes':None, 'required_bytes':None}

    def save(decision, reason):
        report.update(decision=decision, reason=reason)
        if record:
            record(stage, report)

    model = os.environ.get('NOGRA_AGENT_MODEL', 'nogra-local')
    try:
        port = int(os.environ.get('NOGRA_AGENT_MODEL_PORT', '8080'))
    except ValueError:
        port = 0
    if not 1 <= port <= 65535:
        save('unavailable', 'invalid_model_port')
        raise ValueError('Invalid local model port.')
    weights = os.environ.get('NOGRA_AGENT_GGUF', '')
    if not weights or model != 'nogra-local':
        save('unmeasured', 'weights_not_configured' if not weights else 'model_alias_not_benchmarked')
        try:
            with extract.model_slot(port, exclusive=True):
                return terminal.model_json(instructions, text, schema, stage, model, port)
        except extract.ModelSlotBusy:
            save('unmeasured', 'slot_reserved')
            raise

    save('unavailable', 'measurement_started')
    weights = Path(weights)
    if not weights.is_absolute():
        save('unavailable', 'weights_not_configured')
        raise ValueError('Expected an absolute local model file.')
    # Include the exact response schema once in the actual prompt. response_format also constrains decoding.
    instructions += '\nOutput JSON schema:\n' + json.dumps(schema, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
    payload = terminal.structured_payload(instructions, text, schema, stage, model)

    def weight_stat():
        try:
            return weights.stat()
        except FileNotFoundError:
            raise context_fit.Unavailable('weights_missing') from None

    def verify():
        current = weight_stat()
        if not os.path.samestat(identity, current) or identity.st_ctime_ns != current.st_ctime_ns:
            raise context_fit.Unavailable('weights_changed')
        model_context.check_server_path(port, weights)
        if context_fit.profile(port, model, context_tokens=window) != profile:
            raise context_fit.Unavailable('profile_changed')

    phase = 'measurement'
    try:
        with extract.model_slot(port, exclusive=True):
            identity = weight_stat()
            if not stat.S_ISREG(identity.st_mode):
                raise context_fit.Unavailable('weights_not_regular')
            measured, profile, memory = model_context.measure_profile(weights, port)
            report.update(model_id=measured['result']['model_id'], profile_sha256=profile,
                          allocatable_bytes=memory.get('allocatable_bytes'), required_bytes=memory.get('required_bytes'))
            if memory['slots'] != 1:
                raise context_fit.Unavailable(memory['reason'])
            window = memory.get('context_tokens', context_fit.CONTEXT_TOKENS)
            report['context_tokens'] = window
            verify()
            save('unavailable', 'rendering_prompt')
            _, tokens = context_fit.prompt_tokens(port, payload['messages'], chat_template_kwargs=payload['chat_template_kwargs'],
                                                  before_tokenize=lambda: save('unavailable', 'tokenizing_prompt'))
            count = len(tokens)
            report['prompt_tokens'] = count
            verify()
            if count + reserve > window:
                save('exceeds', 'prompt_plus_reserve_exceeds_context')
                raise Stopped('Local context exceeded: ' + str(count) + ' prompt + ' + str(reserve) + ' reserved.')
            save('fits', 'measured_with_output_reserve')
            phase = 'inference'
            response = context_fit.request_json(port, '/v1/chat/completions', payload,
                                                timeout=measured.get('inference_timeout_s', terminal.MODEL_IO_TIMEOUT_S),
                                                max_bytes=terminal.MODEL_RESPONSE_BYTES)
            choice, = response['choices']
            usage = response['usage']
            completed = usage['completion_tokens']
            if (response['model'] != model or choice['finish_reason'] != 'stop'
                    or choice['message']['role'] != 'assistant' or type(usage['prompt_tokens']) is not int
                    or usage['prompt_tokens'] != count or type(completed) is not int or not 1 <= completed <= reserve
                    or type(usage['total_tokens']) is not int or usage['total_tokens'] != count + completed):
                raise context_fit.Unavailable('unverified_model_usage')
            result = json.loads(choice['message']['content'], object_pairs_hook=terminal.unique_object)
            verify()
            report['completion_tokens'] = completed
            save('fits', 'usage_verified')
            return result
    except Stopped:
        raise
    except FileNotFoundError:
        reason = 'profile_files_unavailable'
    except extract.ModelSlotBusy:
        reason = 'slot_reserved'
    except TimeoutError:
        reason = phase + '_timeout'
    except context_fit.Unavailable as exc:
        reason = str(exc)
    except (ConnectionError, http.client.HTTPException):
        reason = 'model_endpoint_unavailable'
    except (OSError, KeyError, ValueError, TypeError, IndexError, RecursionError):
        reason = phase + '_unavailable'
    # A transport timeout cannot erase the prompt count observed immediately before dispatch.
    save('fits' if reason == 'inference_timeout' else 'unavailable', reason)
    raise ValueError('Local structured model unavailable: ' + reason)
