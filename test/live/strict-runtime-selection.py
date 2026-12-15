#!/usr/bin/env python3
"""Offline checks of the launcher's runtime selection policy."""
from functools import partial
from pathlib import Path
import runpy
import sys

policy = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'lib' / 'strict-runtime-policy.py'))
normalize = policy['receipt_from_observations']
PIN_FIELDS = policy['PIN_FIELDS']


def self_test():
    select_runtime = partial(policy['select_runtime'], required_role='pinned-cli')
    descriptor = dict.fromkeys(policy['FIELDS'], 'fixture')
    descriptor.update(platform='Linux', uid='1000', gid='1000', client_role='pinned-cli',
                      namespace_types='ipc,mnt,net,pid,user,uts', userns_max='100',
                      unprivileged_userns_clone='1')
    for index, key in enumerate((k for k in descriptor if k.endswith('_sha256')), start=1):
        descriptor[key] = f'{index:064x}'
    expected = normalize(descriptor)
    different = normalize({**descriptor, 'kernel_release': 'changed'})
    changed_entrypoint = normalize({**descriptor, 'client_entrypoint_sha256': 'a' * 64})
    seen = []
    observed = expected

    def observer(pins):
        assert pins == {key: descriptor[key] for key in PIN_FIELDS}
        seen.append(True)
        return observed

    assert select_runtime(None, observer)['code'] == 'runtime-selection-invalid'
    forged = {**expected, 'descriptor': {**descriptor, 'kernel_release': 'changed'}}
    assert select_runtime(forged, observer)['code'] == 'runtime-selection-invalid'
    invalid_text = {**expected, 'descriptor': {**descriptor, 'kernel_release': '\ud800'}}
    assert select_runtime(invalid_text, observer)['code'] == 'runtime-selection-invalid'
    assert not seen
    assert select_runtime(expected, observer) == {
        'kind': 'runtime-selected', 'fingerprint_sha256': expected['fingerprint_sha256']}
    for observed, code in ((different, 'runtime-fingerprint-mismatch'),
                           (changed_entrypoint, 'runtime-fingerprint-mismatch'),
                           (forged, 'runtime-observation-invalid'),
                           (None, 'runtime-observation-invalid')):
        assert select_runtime(expected, observer) == {'kind': 'refused', 'code': code}
    assert len(seen) == 5

    def unavailable(_pins):
        raise OSError('private path from observer')

    assert select_runtime(expected, unavailable) == {
        'kind': 'refused', 'code': 'runtime-observation-unavailable'}

    assert select_runtime(expected, lambda _pins: {'kind': 'cleanup-unproven'}) == {
        'kind': 'refused', 'code': 'runtime-observation-cleanup-unproven'}
    print('strict-runtime-selection self-test passed')


if __name__ == '__main__':
    if sys.argv[1:] != ['--self-test'] or sys.flags.optimize:
        raise SystemExit(2)
    self_test()
