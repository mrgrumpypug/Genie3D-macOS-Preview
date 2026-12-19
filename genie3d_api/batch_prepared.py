"""Integrity receipt for reviewed subjects; original inputs remain immutable."""
from pathlib import Path
import json
from genie3d_api.batch_store import atomic_json, file_hash


def record_prepared(source: Path, mask: Path) -> None:
    from PIL import Image, ImageOps
    with Image.open(source) as image:
        size = ImageOps.exif_transpose(image).size
    with Image.open(mask) as image:
        if image.format != 'PNG' or image.size != size or 'A' not in image.getbands():
            raise ValueError('Prepared subject must be a PNG matching the original image dimensions.')
        alpha = image.getchannel('A')
        if alpha.getbbox() is None:
            raise ValueError('Prepared subject is empty.')
    with Image.open(mask) as image:
        image.verify()
    atomic_json(mask.with_suffix('.json'), {'source_sha256': file_hash(source), 'mask_sha256': file_hash(mask)})


def reviewed_subject(source: Path) -> Path | None:
    mask = source.parent / 'prepared.png'
    receipt = mask.with_suffix('.json')
    if not mask.exists() and not receipt.exists():
        return None
    try:
        value = json.loads(receipt.read_text(encoding='utf-8'))
        if value['source_sha256'] == file_hash(source) and value['mask_sha256'] == file_hash(mask):
            return mask
    except (OSError, ValueError, KeyError):
        pass
    raise ValueError('Reviewed subject integrity check failed. Retry with the original input.')
