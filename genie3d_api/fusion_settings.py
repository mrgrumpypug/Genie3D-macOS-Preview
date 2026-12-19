"""Validated per-photo inference profiles, bound before source sorting/deduplication."""
import math


def validate_image_settings(value, count):
    if not isinstance(value, list) or (value and len(value) != count):
        raise ValueError('Image settings must be empty or contain one profile per photo.')
    for profile in value:
        if not isinstance(profile, dict) or set(profile) != {'steps', 'guidance'}:
            raise ValueError('Each image profile needs steps and guidance only.')
        steps, guidance = profile['steps'], profile['guidance']
        if type(steps) is not int or not 10 <= steps <= 75:
            raise ValueError('Image inference steps must be an integer from 10 to 75.')
        if type(guidance) not in (int, float) or not math.isfinite(guidance) or not 1 <= guidance <= 10:
            raise ValueError('Image guidance must be a number from 1 to 10.')
    return value


def bind_image_settings(paths, profiles):
    from genie3d_api.fusion_evidence import file_identity
    validate_image_settings(profiles, len(paths))
    bound = {}
    for path, profile in zip(paths, profiles):
        identity = file_identity(path)
        if identity in bound and bound[identity] != profile:
            raise ValueError('Duplicate photos must use the same inference settings.')
        bound[identity] = dict(profile)
    return bound


def candidate_settings(settings, source_id):
    return {key: settings[key] for key in ('steps', 'guidance', 'octree_res')} | settings.get('image_settings', {}).get(source_id, {})
