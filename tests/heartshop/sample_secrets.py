#!/usr/bin/env python3
"""Acceptance: values copied unchanged from config/env.example never act as configuration."""
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

PROBE = r"""<?php
require 'public/heartshop/api/lib.php';
try { $s = secrets(); } catch (Throwable $e) { echo "refused"; exit; }
$sign = function (string $name, string $key): string {
    $t = time(); $raw = '{}';
    $v1 = base64_encode(hash_hmac('sha256', "$t.$raw", $key, true));
    return verifySignature("t=$t,v1=$v1", $raw, $name) ? 'accepted' : 'rejected';
};
echo "loaded";
foreach (['PAYMOVE_TRANSACTION_SECRET', 'PAYMOVE_WEBHOOK_SECRET'] as $name) {
    $sample = getenv('SAMPLE_' . $name);
    echo " $name=" . $sign($name, $sample);
}
echo " real=" . $sign('PAYMOVE_TRANSACTION_SECRET', 'real-signing-secret-for-test');
echo " furgonetka=" . (($s['FURGONETKA_TOKEN'] ?? '') === '' ? 'unset' : 'set');
"""


def parse(text):
    return dict(line.split('=', 1) for line in text.splitlines()
                if line and not line.startswith(';') and '=' in line)


def run(fixture, private, overrides):
    example = parse((ROOT / 'config/env.example').read_text())
    origin = subprocess.run(
        ['php', '-r', "echo (require 'public/heartshop/api/config.real.php')['shop']['origins'][0];"],
        cwd=fixture, check=True, capture_output=True, text=True).stdout
    values = {**example, 'SHOP_ORIGIN': origin, **overrides}
    env_file = private / '.env'
    env_file.write_text(''.join(f'{k}={v}\n' for k, v in values.items()))
    env_file.chmod(0o600)
    samples = {f'SAMPLE_{k}': v for k, v in example.items()}
    return subprocess.run(
        ['php', 'probe.php'], cwd=fixture, check=True, capture_output=True, text=True,
        env={**os.environ, **samples, 'ACCEPTANCE_ENV': str(env_file)}).stdout


with tempfile.TemporaryDirectory(prefix='heartshop-sample-') as temp:
    base = Path(temp).resolve()
    fixture, private = base / 'repo', base / 'private'
    shutil.copytree(ROOT, fixture, ignore=shutil.ignore_patterns('.git', 'var', 'private', '__pycache__', '.factory'))
    private.mkdir(mode=0o700)
    api = fixture / 'public/heartshop/api'
    (api / 'config.php').rename(api / 'config.real.php')
    (api / 'config.php').write_text(
        "<?php $c = require __DIR__ . '/config.real.php'; $c['env_file'] = getenv('ACCEPTANCE_ENV'); return $c;\n")
    (fixture / 'probe.php').write_text(PROBE)

    untouched = run(fixture, private, {})
    assert untouched == 'refused', f'unedited sample configuration was accepted: {untouched}'
    print('PASS an unedited sample configuration is refused')

    result = run(fixture, private, {
        'PAYMOVE_API_KEY': 'real-api-key-for-test',
        'PAYMOVE_PRODUCT_ID': 'real-product-id-for-test',
        'PAYMOVE_TRANSACTION_SECRET': 'real-signing-secret-for-test',
    })
    assert 'PAYMOVE_WEBHOOK_SECRET=rejected' in result, f'sample webhook secret still signs events: {result}'
    assert 'PAYMOVE_TRANSACTION_SECRET=rejected' in result and 'real=accepted' in result, result
    print('PASS a sample signing secret left beside a real one signs nothing')

    if 'FURGONETKA_TOKEN' in parse((ROOT / 'config/env.example').read_text()):
        assert 'furgonetka=unset' in result, f'sample Furgonetka token still authorises: {result}'
        print('PASS the sample Furgonetka token is treated as unset')
