/**
 * Model Manifest & Dynamic Pre-Flight Recommendation Types
 * Used by DropZone Model Picker and Model Orchestration pipeline.
 */

export type RecommendationStatus = 'Comfortable' | 'Tight' | 'Offloaded' | 'Unsupported';

export interface ModelManifest {
  model: {
    id: string;
    role: 'text_to_reference' | string;
    variant: string;
    backend: 'diffusers' | string;
  };
  hardware_profile: {
    tested_vram_mb: number;
    tested_ram_mb: number;
    tested_device: string;
    precision: 'fp16' | 'bf16' | 'int8' | 'int4' | string;
    cpu_offload: 'none' | 'selective' | 'sequential' | 'model';
    vae_tiling: boolean;
  };
  capabilities: {
    text_to_image: boolean;
    image_editing: boolean;
    negative_prompt: boolean;
    recommended_for_3d: boolean;
    arbitrary_multiview_reconstruction?: boolean;
    unordered_photos_to_mesh?: boolean;
    single_image_to_mesh?: boolean;
  };
  handoff: {
    unload_after_generation: boolean;
    release_cuda_cache: boolean;
    output_adapter: 'canonical_3d_reference' | string;
  };
}

export interface ModelPreflightInfo {
  adapter_available?: boolean;
  runtime_reason?: string;
  id: string;
  name: string;
  tier: 'Lightweight' | 'Balanced' | 'Quality' | 'Experimental';
  description?: string;
  status: RecommendationStatus;
  status_message: string;
  tested_vram_mb: number;
  tested_ram_mb: number;
  free_vram_mb: number;
  free_ram_mb: number;
  headroom_vram_mb: number;
  is_installed: boolean;
  manifest: ModelManifest;
}

export interface PreflightResponse {
  models: ModelPreflightInfo[];
  active_model_id: string;
  device_name: string;
  total_vram_mb: number;
  free_vram_mb: number;
  total_ram_mb: number;
  free_ram_mb: number;
}
