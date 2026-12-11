import os
import re
from urllib.parse import urlsplit

import pytest


INTEGRATION_MODULES = {'test_ingest.py', 'test_analyze_e2e.py'}


def pytest_configure():
    target = os.environ.get('CLAUSIFY_TEST_DATABASE_URL')
    if not target:
        os.environ['DATABASE_URL'] = ''
        return
    parsed = urlsplit(target)
    if (parsed.scheme not in {'postgres', 'postgresql'} or parsed.query or not re.fullmatch(r'/[a-z][a-z0-9_]*_test', parsed.path)):
        raise pytest.UsageError('CLAUSIFY_TEST_DATABASE_URL must name a dedicated PostgreSQL database ending in _test')
    os.environ['DATABASE_URL'] = target


def pytest_collection_modifyitems(items):
    if not os.environ.get('CLAUSIFY_TEST_DATABASE_URL'):
        for item in items:
            if item.path.name in INTEGRATION_MODULES:
                item.add_marker(pytest.mark.skip(reason='Requires isolated CLAUSIFY_TEST_DATABASE_URL'))
