"""Shared promotion policy: a failed assembly never owns the normal result."""
from copy import deepcopy


def decide_assembly(report, reference_source_id, *, action='assemble', proposal_asset=None):
    if action not in ('assemble', 'use_candidate'):
        raise ValueError('Unknown cached reconstruction action')
    result = deepcopy(report or {})
    result['reference_source_id'] = reference_source_id
    result['proposal_asset'] = proposal_asset
    result['visual_review'] = result.get('visual_review', 'pending')
    if action == 'use_candidate':
        result.update(decision='candidate_only', accepted=False, rejection_reasons=[],
                      visual_review='pending', proposal_asset=None,
                      summary='Selected preserved candidate; multi-view assembly was not applied.')
        return result
    reasons = list(result.get('rejection_reasons') or [])
    if result.get('accepted') is not True:
        reasons.append('Assembly geometry checks did not pass')
    if result.get('per_view_gate_passed') is not True:
        reasons.append('Photographic non-regression checks did not pass')
    if result.get('contributors', 0) < 2:
        reasons.append('Preserved useful geometry from multiple sources is not established')
    validation=result.get('automatic_validation') or {}
    automatic_verified=(result.get('revision')=='automatic-original-regions-v1' and
        validation.get('version')==1 and
        all(validation.get(key) is True for key in
            ('passed','original_triangles','seam_topology','independent_photos')) and
        result.get('source_preservation_checked') is True and
        result.get('seam_checks_passed') is True)
    # Normal generation uses measured automatic checks. Human visual review
    # remains separate metadata; never fabricate a passed review per job.
    if result['visual_review'] != 'passed' and not automatic_verified:
        reasons.append('Visual feature and seam review has not passed')
    result['promotion_validation']='automatic' if automatic_verified else 'reviewed' if result['visual_review']=='passed' else 'pending'
    result['proposal_checks_accepted'] = result.get('accepted', False)
    result['rejection_reasons'] = list(dict.fromkeys(reasons))
    result['decision'] = 'rejected' if reasons else 'accepted'
    result['accepted'] = not reasons
    if reasons:
        result['summary'] = 'Assembly not applied. Preserved reference retained. ' + '; '.join(result['rejection_reasons'])
    return result
