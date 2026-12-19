import io
import os
import gc
import random
from typing import Optional, Dict, Any

try:
    import torch
except ImportError:
    torch = None

from .base_adapter import BaseRuntimeAdapter, RuntimeState
from .preflight import wait_for_memory_availability
from .runtime_registry import require_reference_adapter
from .installation import inspect_installation
from genie3d_api.reference_progress import report as report_reference_progress
from genie3d_api.device_utils import best_torch_device, empty_device_cache, is_gpu_available

class DiffusersAdapter(BaseRuntimeAdapter):
    def __init__(self, model_id: str, manifest: dict):
        super().__init__(model_id, manifest)
        self.pipeline = None

    def load(self):
        self._set_state(RuntimeState.STARTING)
        try:
            adapter_id = require_reference_adapter(self.manifest)
            installed = inspect_installation(self.manifest)
            if not installed['installed']:
                raise FileNotFoundError(f"Incomplete installation for {self.model_id}: {', '.join(installed['missing'])}")
            memory = wait_for_memory_availability(self.manifest)
            if memory['status'] == 'Unsupported':
                raise RuntimeError(memory['status_message'])
            if torch is None:
                raise RuntimeError("PyTorch is not available.")

            device = best_torch_device()
            hw = self.manifest.get("hardware_profile", {})
            precision = hw.get("precision", "fp16")
            vae_tiling = hw.get("vae_tiling", False)
            cpu_offload = hw.get("cpu_offload", "none")

            torch_dtype = torch.float16 if (device in ("cuda", "mps") and precision in ["fp16", "int8", "int4"]) else torch.float32

            from genie3d_api.runtime_paths import WEIGHTS
            local_weight_dir = str(WEIGHTS / self.model_id)

            if adapter_id == "flux2-klein-gguf":
                from diffusers import (
                    Flux2KleinPipeline,
                    Flux2Transformer2DModel,
                    GGUFQuantizationConfig,
                    AutoencoderKLFlux2,
                    FlowMatchEulerDiscreteScheduler,
                )
                from transformers import AutoModelForCausalLM, Qwen2TokenizerFast

                gguf_path = None
                if os.path.isdir(local_weight_dir):
                    for f in os.listdir(local_weight_dir):
                        if f.endswith(".gguf"):
                            gguf_path = os.path.join(local_weight_dir, f)
                            break

                if not gguf_path or not os.path.exists(gguf_path):
                    raise FileNotFoundError(
                        f"FLUX.2 klein 9B GGUF weights not found at {local_weight_dir}. "
                    )

                config_path = os.path.join(local_weight_dir, "config.json")
                if not os.path.exists(config_path):
                    import json
                    cfg = {
                        "_class_name": "Flux2Transformer2DModel",
                        "_diffusers_version": "0.37.0.dev0",
                        "attention_head_dim": 128,
                        "axes_dims_rope": [32, 32, 32, 32],
                        "eps": 1e-06,
                        "guidance_embeds": False,
                        "in_channels": 128,
                        "joint_attention_dim": 12288,
                        "mlp_ratio": 3.0,
                        "num_attention_heads": 32,
                        "num_layers": 8,
                        "num_single_layers": 24,
                        "out_channels": None,
                        "patch_size": 1,
                        "rope_theta": 2000,
                        "timestep_guidance_channels": 256,
                    }
                    with open(config_path, "w", encoding="utf-8") as f:
                        json.dump(cfg, f, indent=2)

                print(f"[DiffusersAdapter] Loading FLUX.2 klein 9B Q4 transformer from {gguf_path}...")
                quantization_config = GGUFQuantizationConfig(compute_dtype=torch.bfloat16)
                transformer = Flux2Transformer2DModel.from_single_file(
                    gguf_path,
                    config=config_path,
                    quantization_config=quantization_config,
                    torch_dtype=torch.bfloat16,
                )

                te_dir = os.path.join(local_weight_dir, "text_encoder")
                print(f"[DiffusersAdapter] Loading 4-bit text encoder from {te_dir}...")
                text_encoder = AutoModelForCausalLM.from_pretrained(
                    te_dir,
                    torch_dtype=torch.bfloat16,
                )

                shared_dir = str(WEIGHTS / "flux2-klein-4b")
                tokenizer = Qwen2TokenizerFast.from_pretrained(os.path.join(shared_dir, "tokenizer"))
                vae = AutoencoderKLFlux2.from_pretrained(os.path.join(shared_dir, "vae"), torch_dtype=torch.bfloat16)
                scheduler = FlowMatchEulerDiscreteScheduler.from_pretrained(os.path.join(shared_dir, "scheduler"))

                pipe = Flux2KleinPipeline(
                    scheduler=scheduler,
                    vae=vae,
                    text_encoder=text_encoder,
                    tokenizer=tokenizer,
                    transformer=transformer,
                    is_distilled=True,
                )
            elif adapter_id == "flux2-klein":
                repo_id = local_weight_dir
                try:
                    from diffusers import Flux2KleinPipeline
                    pipe = Flux2KleinPipeline.from_pretrained(
                        repo_id,
                        torch_dtype=torch.bfloat16 if (device == "cuda" and torch.cuda.is_bf16_supported()) else (torch.float16 if device in ("cuda", "mps") else torch.float32),
                    )
                except Exception as e:
                    if isinstance(e, (MemoryError, torch.OutOfMemoryError)):
                        raise
                    print(f"[DiffusersAdapter] Flux2Klein loading notice ({e}). Falling back to AutoPipeline...")
                    from diffusers import AutoPipelineForText2Image
                    pipe = AutoPipelineForText2Image.from_pretrained(
                        repo_id,
                        torch_dtype=torch_dtype,
                        variant="fp16" if device in ("cuda", "mps") else None,
                    )
            else:
                raise ValueError(f"DiffusersAdapter does not support adapter_id: {adapter_id}")

            if vae_tiling:
                if hasattr(pipe, "enable_vae_tiling"):
                    try:
                        pipe.enable_vae_tiling()
                    except Exception:
                        pass
                elif hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
                    pipe.vae.enable_tiling()

            if device == "cuda":
                if cpu_offload == "selective" and hasattr(pipe, "enable_model_cpu_offload"):
                    pipe.enable_model_cpu_offload()
                elif cpu_offload == "sequential" and hasattr(pipe, "enable_sequential_cpu_offload"):
                    pipe.enable_sequential_cpu_offload()
                else:
                    pipe.to(device)
            elif device == "mps":
                pipe.to("mps")
            else:
                pipe.to("cpu")

            self.pipeline = pipe
            self._set_state(RuntimeState.READY)
        except Exception as e:
            self._set_state(RuntimeState.FAILED, str(e))
            raise

    def generate(self, request: Dict[str, Any]) -> bytes:
        if self.state != RuntimeState.READY:
            raise RuntimeError(f"Cannot generate in state: {self.state}")
        
        self._set_state(RuntimeState.GENERATING)
        try:
            generator = None
            if torch is not None and is_gpu_available():
                try:
                    generator = torch.Generator(device=self.pipeline.device).manual_seed(int(request.get("seed", 42)))
                except Exception:
                    generator = torch.Generator(device=best_torch_device()).manual_seed(int(request.get("seed", 42)))

            call_kwargs = {
                "prompt": request["prompt"],
                "num_inference_steps": request.get("steps", 4),
                "guidance_scale": request.get("guidance_scale", 4.0),
                "generator": generator,
                "width": request.get("width", 512),
                "height": request.get("height", 512),
            }
            if request.get("negative_prompt"):
                call_kwargs["negative_prompt"] = request["negative_prompt"]
            if request.get("image") is not None:
                # Klein's reference-image input is separate from text-to-image.
                # Never silently drop a reference on an incompatible adapter.
                if not self.manifest.get("capabilities", {}).get("image_editing"):
                    raise ValueError("This model does not support reference image editing.")
                call_kwargs["image"] = request["image"]

            def on_step_end(pipe, index, timestep, callback_kwargs):
                total = getattr(pipe, "num_timesteps", call_kwargs["num_inference_steps"])
                report_reference_progress("generating", index + 1, total)
                if index + 1 >= total:
                    report_reference_progress("decoding")
                return callback_kwargs

            # Supported FLUX pipelines expose the Diffusers step callback. Do
            # not request tensors: progress must not retain/copy GPU allocations.
            call_kwargs["callback_on_step_end"] = on_step_end
            call_kwargs["callback_on_step_end_tensor_inputs"] = []
            result = self.pipeline(**call_kwargs)
            out_img = result.images[0]
            
            if out_img.mode != "RGB":
                out_img = out_img.convert("RGB")
                
            buf = io.BytesIO()
            out_img.save(buf, format="PNG")
            png_bytes = buf.getvalue()
            
            self._set_state(RuntimeState.READY)
            return png_bytes
        except Exception as e:
            self._set_state(RuntimeState.FAILED, str(e))
            raise

    def cancel(self):
        # Graceful cancellation in diffusers is typically via callback which is complex to inject generically.
        # Fallback to RESTART_REQUIRED.
        if self.state == RuntimeState.GENERATING:
            self._set_state(RuntimeState.RESTART_REQUIRED, "Cancellation requested during Diffusers generation")

    def purge(self):
        if self.pipeline is not None:
            del self.pipeline
            self.pipeline = None
        gc.collect()
        empty_device_cache()
        self._set_state(RuntimeState.STOPPED)
