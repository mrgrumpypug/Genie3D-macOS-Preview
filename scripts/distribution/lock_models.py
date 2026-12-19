"""Resolve exact official revisions, file sizes and hashes for the baseline wizard."""
import fnmatch
import json
from pathlib import Path
from huggingface_hub import HfApi

ROOT = Path(__file__).resolve().parents[2]
SPECS = [
    ('hunyuan21', 'Hunyuan3D 2.1', 'tencent/Hunyuan3D-2.1', '0b94677654c57bb9a6b6845cd7b704ccf551d327', ['hunyuan3d-dit-v2-1/config.yaml', 'hunyuan3d-dit-v2-1/model.fp16.ckpt'], True, 'Image-to-3D generation'),
    ('flux2-klein-4b', 'FLUX.2 klein 4B', 'black-forest-labs/FLUX.2-klein-4B', 'e7b7dc27f91deacad38e78976d1f2b499d76a294', ['model_index.json', 'scheduler/*', 'text_encoder/*', 'tokenizer/*', 'transformer/*', 'vae/*'], False, 'Optional text-to-image generation'),
    ('birefnet', 'BiRefNet segmentation', 'ZhengPeng7/BiRefNet', 'e2bf8e4460fc8fa32bba5ea4d94b3233d367b0e4', ['BiRefNet_config.py', 'birefnet.py', 'config.json', 'model.safetensors'], True, 'Automatic subject segmentation'),
    ('sam2', 'SAM 2.1 refinement', 'facebook/sam2.1-hiera-tiny', 'de431c4043854a71d8101e17995dfe596bf101a5', ['*.json', 'model.safetensors'], True, 'Interactive subject refinement'),
    ('da3-base', 'DA3 photo evidence', 'depth-anything/DA3-BASE', 'f4a6c9b3c95e41c82048423d3493a81ec3fa810e', ['config.json', 'model.safetensors'], True, 'Multi-photo Fusion pipeline'),
]


def main():
    api = HfApi()
    models = []
    for key, name, repo, revision, patterns, default, purpose in SPECS:
        info = api.model_info(repo, revision=revision, files_metadata=True)
        files = []
        for entry in info.siblings:
            if any(fnmatch.fnmatch(entry.rfilename, p) for p in patterns):
                files.append({'path': entry.rfilename, 'size': entry.size,
                              'sha256': entry.lfs.sha256 if entry.lfs else None,
                              'git_blob': entry.blob_id})
        if not files or any(f['size'] is None for f in files):
            raise RuntimeError(f'Incomplete official metadata: {repo}')
        models.append(dict(id=key, name=name, repository=repo, revision=info.sha,
                           patterns=patterns, default=default, purpose=purpose, files=files))
    (ROOT / 'scripts/distribution/model-lock.json').write_text(json.dumps(models, indent=2))
    print([(m['id'], sum(f['size'] for f in m['files'])) for m in models])


if __name__ == '__main__':
    main()
