from hashlib import sha256
from pathlib import Path

import pytest
from fastapi import HTTPException

from app.services.verified_upload import settings, verified_upload


PDF_NAME = '6b77aa5f-f390-4098-a9bc-e58d8c593642.pdf'
PDF_BYTES = b'%PDF-1.7\nverified upload fixture\n'
PDF_HASH = sha256(PDF_BYTES).hexdigest()


@pytest.fixture
def upload(tmp_path, monkeypatch):
    root = tmp_path / 'backend' / 'uploads'
    root.mkdir(parents=True)
    stored = root / PDF_NAME
    stored.write_bytes(PDF_BYTES)
    worker = tmp_path / 'ai-service'
    worker.mkdir()
    monkeypatch.chdir(worker)
    monkeypatch.setattr(settings, 'upload_dir', root.as_posix())
    return stored


@pytest.mark.parametrize('path_form', [
    pytest.param(str, id='native-absolute'),
    pytest.param(Path.as_posix, id='forward-slash-absolute'),
    pytest.param(lambda p: str(Path(p.parent.name) / p.name), id='multer-relative'),
    pytest.param(lambda p: f'{p.parent.name}/{p.name}', id='forward-slash-relative'),
    pytest.param(lambda p: p.name, id='filename-only'),
])
def test_verified_upload_resolves_path_forms_from_worker_cwd(upload, path_form):
    with verified_upload(path_form(upload), PDF_HASH) as snapshot:
        assert snapshot.read() == PDF_BYTES


@pytest.mark.parametrize('unsafe_form', [
    pytest.param(lambda p: f'../uploads/{p.name}', id='parent-traversal'),
    pytest.param(lambda p: f'uploads\\..\\uploads\\{p.name}', id='backslash-traversal'),
    pytest.param(lambda p: f'uploads/subdir/{p.name}', id='nested-entry'),
    pytest.param(lambda p: f'other/{p.name}', id='unrelated-relative-parent'),
    pytest.param(lambda p: str(p.parent.with_name('uploads-other') / p.name), id='outside-absolute-root'),
    pytest.param(lambda p: f'C:{p.name}', id='windows-drive-relative'),
    pytest.param(lambda p: f'\\uploads\\{p.name}', id='windows-root-relative'),
    pytest.param(lambda p: 'NUL.pdf', id='windows-device-name'),
])
def test_unsafe_paths_do_not_fall_back_to_a_matching_filename(upload, unsafe_form):
    with pytest.raises(HTTPException) as error:
        with verified_upload(unsafe_form(upload), PDF_HASH):
            pytest.fail('unsafe path returned a snapshot')
    assert error.value.detail['error']['code'] == 'UNSAFE_CONTRACT_FILE_PATH'


def test_relative_path_still_requires_matching_pdf_bytes(upload):
    upload.write_bytes(b'%PDF-1.7\nmodified fixture\n')
    with pytest.raises(HTTPException) as error:
        with verified_upload(str(Path('uploads') / upload.name), PDF_HASH):
            pytest.fail('modified file returned a snapshot')
    assert error.value.detail['error']['code'] == 'CONTRACT_FILE_INTEGRITY_ERROR'


def test_relative_path_still_rejects_a_symbolic_link(upload):
    linked = upload.with_name('linked.pdf')
    try:
        linked.symlink_to(upload)
    except OSError as exc:
        pytest.skip(f'File symlinks are unavailable on this host: {exc.strerror}')
    with pytest.raises(HTTPException) as error:
        with verified_upload(str(Path('uploads') / linked.name), PDF_HASH):
            pytest.fail('symbolic link returned a snapshot')
    assert error.value.detail['error']['code'] == 'UNSAFE_CONTRACT_FILE_PATH'
