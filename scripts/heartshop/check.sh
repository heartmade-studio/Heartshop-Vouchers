#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
for file in public/heartshop/api/*.php scripts/heartshop/*.php scripts/dev/*.php tests/heartshop/*.php tests/heartshop/fixtures/*.php; do
  php -l "$file"
done
for file in public/heartshop/assets/*.js scripts/dev/*.js; do node --check "$file"; done
php scripts/heartshop/build-storefront.php --check
python3 tests/heartshop/indexing.py
python3 tests/heartshop/core.py
python3 tests/heartshop/standalone.py
python3 tests/heartshop/mounted.py
python3 tests/heartshop/sample_secrets.py
python3 -m py_compile scripts/heartshop/http-acceptance.py
git diff --check
