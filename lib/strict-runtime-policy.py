"""Canonical runtime evidence and selection for trusted host callers.

No I/O or support verdict. The caller owns the required role and the
preselected receipt. Only the observer may collect fresh evidence.
"""
import hashlib
import json

MAX_RECEIPT_BYTES = 512 * 1024
SCHEMA = 'strict-runtime-receipt/v1'


class ReceiptUnavailable(RuntimeError):
    pass


FIELDS = ('platform', 'kernel_release', 'machine', 'uid', 'gid', 'client_role', 'client_entrypoint_sha256', 'client_sha256',
          'client_version', 'node_sha256', 'node_version', 'bwrap_sha256', 'bwrap_version',
          'filesystem_type', 'filesystem_source_sha256', 'mount_options_sha256',
          'namespace_types', 'userns_max', 'unprivileged_userns_clone')
PIN_FIELDS = ('client_sha256', 'client_entrypoint_sha256', 'node_sha256', 'bwrap_sha256')


def _is_digest(value):
    return type(value) is str and len(value) == 64 and all(c in '0123456789abcdef' for c in value)


def receipt_from_observations(observations):
    if type(observations) is not dict or set(observations) != set(FIELDS):
        raise ReceiptUnavailable('incomplete or unexpected descriptor fields')
    d = dict(observations)
    for key, value in d.items():
        if type(value) is not str or not value or len(value.encode('utf-8')) > 4096 or any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise ReceiptUnavailable('invalid descriptor field: ' + key)
    if d['platform'] != 'Linux':
        raise ReceiptUnavailable('Linux observations required')
    if d['client_role'] not in ('pinned-cli', 'node-channel-control'):
        raise ReceiptUnavailable('invalid client role')
    for key in (*PIN_FIELDS, 'filesystem_source_sha256', 'mount_options_sha256'):
        if not _is_digest(d[key]):
            raise ReceiptUnavailable('invalid digest')
    for key in ('uid', 'gid', 'userns_max'):
        if not d[key].isascii() or not d[key].isdigit():
            raise ReceiptUnavailable('invalid numeric prerequisite')
    if d['unprivileged_userns_clone'] not in ('0', '1', 'not-exposed'):
        raise ReceiptUnavailable('invalid userns flag')
    if not {'user', 'mnt', 'pid', 'net', 'ipc', 'uts'}.issubset(set(d['namespace_types'].split(','))):
        raise ReceiptUnavailable('required namespace metadata missing')
    canonical = json.dumps({'schema': SCHEMA, 'descriptor': d}, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()
    return {'schema': SCHEMA, 'descriptor': d, 'fingerprint_sha256': hashlib.sha256(canonical).hexdigest()}


def canonical_receipt(value):
    if type(value) is not dict or set(value) != {'schema', 'descriptor', 'fingerprint_sha256'}:
        return None
    if type(value['schema']) is not str or type(value['fingerprint_sha256']) is not str:
        return None
    try:
        canonical = receipt_from_observations(value['descriptor'])
    except (ReceiptUnavailable, UnicodeError):
        return None
    return canonical if canonical == value else None


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate runtime field')
    return result


def parse_runtime_selection(data, *, required_role):
    """Accept one bounded UTF-8 receipt, rejecting duplicate decoded keys at any depth."""
    if type(data) is not bytes or len(data) > MAX_RECEIPT_BYTES:
        return None
    try:
        value = json.loads(data.decode('utf-8'), object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError):
        return None
    return _selected(value, required_role)


def _selected(value, role):
    selected = canonical_receipt(value)
    if selected is None or type(role) is not str or selected['descriptor']['client_role'] != role:
        return None
    return selected


def select_runtime(expected, observe, *, required_role):
    """Check one launcher-selected receipt against a new trusted observation.

    The launcher owns the selection. The observer must validate these
    executable pins before executing version commands and must sample
    current metadata on every call. It returns a canonical receipt or the
    fixed cleanup-unproven result when helper cleanup cannot be confirmed.
    """
    selected = _selected(expected, required_role)
    if selected is None:
        return {'kind': 'refused', 'code': 'runtime-selection-invalid'}
    pins = {key: selected['descriptor'][key] for key in PIN_FIELDS}
    try:
        observed = observe(pins)
    except Exception:
        return {'kind': 'refused', 'code': 'runtime-observation-unavailable'}
    if type(observed) is dict and observed == {'kind': 'cleanup-unproven'}:
        return {'kind': 'refused', 'code': 'runtime-observation-cleanup-unproven'}
    current = canonical_receipt(observed)
    if current is None:
        return {'kind': 'refused', 'code': 'runtime-observation-invalid'}
    if current != selected:
        return {'kind': 'refused', 'code': 'runtime-fingerprint-mismatch'}
    return {'kind': 'runtime-selected', 'fingerprint_sha256': selected['fingerprint_sha256']}
