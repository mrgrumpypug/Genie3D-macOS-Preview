import os
import json
import uuid
import shutil
import zipfile
import tempfile
from datetime import datetime, timezone
from typing import Dict, Any, Optional, List

PROJECT_MIMETYPE = "application/x-genie3d-project"
CURRENT_FORMAT_VERSION = 2
APPLICATION_VERSION = "Genie3D 0.8.0"
PROJECT_CAPABILITIES = {"photo_review": 1, "surface_controls": 1, "cookie_cutter": 1}

class ProjectService:
    @staticmethod
    def create_manifest(project_uuid: Optional[str] = None) -> Dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        return {
            "format": "Genie3D Project",
            "format_version": CURRENT_FORMAT_VERSION,
            "project_uuid": project_uuid or str(uuid.uuid4()),
            "created_at": now,
            "modified_at": now,
            "created_with": APPLICATION_VERSION,
            "minimum_reader_version": "0.8.0",
        }

    @staticmethod
    def save_project(
        destination_path: str,
        project_state: Dict[str, Any],
        source_image_path: Optional[str] = None,
        source_image_bytes: Optional[bytes] = None,
        mask_image_path: Optional[str] = None,
        mask_image_bytes: Optional[bytes] = None,
        mesh_glb_path: Optional[str] = None,
        mesh_glb_bytes: Optional[bytes] = None,
        concept_image_paths: Optional[List[str]] = None,
        concept_image_bytes_list: Optional[List[bytes]] = None,
        concept_mask_bytes_list: Optional[List[bytes]] = None,
        mesh_bytes_list: Optional[List[bytes]] = None,
        mesh_edit_bytes_list: Optional[List[bytes]] = None,
        mesh_preview_bytes_list: Optional[List[bytes]] = None,
        sculpt_history: Optional[List[Dict[str, Any]]] = None,
        sculpt_history_raw: Optional[str] = None,
        include_source: bool = True,
        include_concepts: bool = True,
        include_meshes: bool = True,
        include_sculpt_history: bool = True,
        reconstruction_dirs: Optional[List[str]] = None,
        multi_image_bytes_list: Optional[List[bytes]] = None,
        multi_image_filenames: Optional[List[str]] = None,
        multi_selection_bytes_list: Optional[List[bytes]] = None,
        mesh_paths_list: Optional[List[str]] = None,
        cutter_image_bytes_list: Optional[List[bytes]] = None,
    ) -> Dict[str, Any]:
        """
        Atomically saves a Genie3D project as a versioned ZIP64 container.
        Ensures intermediate failure does not corrupt an existing target file.
        Accepts either file paths or in-memory byte buffers.
        """
        dest_dir = os.path.dirname(os.path.abspath(destination_path))
        os.makedirs(dest_dir, exist_ok=True)

        temp_fd, temp_file_path = tempfile.mkstemp(
            prefix=".saving-",
            suffix=".tmp",
            dir=dest_dir,
        )
        os.close(temp_fd)

        try:
            manifest = ProjectService.create_manifest(project_state.get("uuid"))
            manifest["modified_at"] = datetime.now(timezone.utc).isoformat()

            project_json_content = {
                "name": project_state.get("name", "robot_concept"),
                "uuid": manifest["project_uuid"],
                "active_concept_id": project_state.get("active_concept_id", "concept_01"),
                "active_mesh_id": project_state.get("active_mesh_id", "mesh_01"),
                "units": project_state.get("units", "mm"),
                "prompt": project_state.get("prompt", ""),
                "revision": project_state.get("revision", 1),
                "source": {},
                "concepts": [],
                "meshes": [],
                "sculpt": {
                    "has_history": bool((sculpt_history or sculpt_history_raw) and include_sculpt_history),
                },
                "ui_state": project_state.get("ui_state", {}),
            }

            with zipfile.ZipFile(
                temp_file_path,
                mode="w",
                compression=zipfile.ZIP_DEFLATED,
                allowZip64=True,
            ) as archive:
                # 1. mimetype (first entry, uncompressed for quick inspection)
                archive.writestr("mimetype", PROJECT_MIMETYPE, compress_type=zipfile.ZIP_STORED)

                # 2. Source images
                if include_source:
                    if source_image_bytes:
                        archive.writestr("source/original.png", source_image_bytes)
                        project_json_content["source"]["original"] = "source/original.png"
                    elif source_image_path and os.path.exists(source_image_path):
                        archive.write(source_image_path, "source/original.png")
                        project_json_content["source"]["original"] = "source/original.png"

                    if mask_image_bytes:
                        archive.writestr("source/mask.png", mask_image_bytes)
                        project_json_content["source"]["mask"] = "source/mask.png"
                    elif mask_image_path and os.path.exists(mask_image_path):
                        archive.write(mask_image_path, "source/mask.png")
                        project_json_content["source"]["mask"] = "source/mask.png"

                    if multi_image_bytes_list and multi_image_filenames:
                        project_json_content["multi_sources"] = []
                        for idx, (mbytes, mname) in enumerate(zip(multi_image_bytes_list, multi_image_filenames)):
                            safe_name = os.path.basename(mname.replace('\\', '/')) or f"image_{idx+1:02d}.png"
                            arcname = f"multi/{idx+1:02d}/{safe_name}"
                            archive.writestr(arcname, mbytes)
                            project_json_content["multi_sources"].append({
                                "name": safe_name,
                                "path": arcname,
                                "size": len(mbytes),
                            })

                    review = project_state.get("photo_review")
                    if review:
                        sources = project_json_content.get("multi_sources", [])
                        items = review.get("items", [])
                        selections = multi_selection_bytes_list or []
                        if review.get("schema_version") != 1 or len(items) != len(sources) or len(selections) != len(items) or len(items) > 20:
                            raise ValueError("Photo review sources and selections must match")
                        ids = set()
                        saved_items = []
                        for idx, item in enumerate(items):
                            identity = item.get("id")
                            if not isinstance(identity, str) or not identity or identity in ids or item.get("source_index") != idx:
                                raise ValueError("Invalid photo review identity")
                            ids.add(identity)
                            metadata = {"id": identity, "source_index": idx, "manual": bool(item.get("manual"))}
                            if selections[idx]:
                                path = f"multi/selections/{idx+1:02d}.png"
                                archive.writestr(path, selections[idx])
                                metadata["selected_path"] = path
                            elif metadata["manual"]:
                                raise ValueError("Missing manual photo selection")
                            saved_items.append(metadata)
                        project_json_content["photo_review"] = {"schema_version": 1, "items": saved_items}

                # 3. Concepts
                if include_concepts:
                    state_concepts = project_state.get("concepts", [])
                    if concept_image_bytes_list:
                        for idx, cbytes in enumerate(concept_image_bytes_list):
                            arcname = f"concepts/concept_{idx+1:02d}/image.png"
                            archive.writestr(arcname, cbytes)
                            concept_meta = {
                                "id": f"concept_{idx+1:02d}",
                                "path": arcname,
                            }
                            if idx < len(state_concepts) and isinstance(state_concepts[idx], dict):
                                for key in ("id", "prompt", "view_plan", "timestamp", "model_id", "mask_revision"):
                                    if key in state_concepts[idx]:
                                        concept_meta[key] = state_concepts[idx][key]
                            if concept_mask_bytes_list and idx < len(concept_mask_bytes_list) and concept_mask_bytes_list[idx]:
                                mask_path = f"concepts/concept_{idx+1:02d}/mask.png"
                                archive.writestr(mask_path, concept_mask_bytes_list[idx])
                                concept_meta["mask_path"] = mask_path
                            project_json_content["concepts"].append(concept_meta)
                    elif concept_image_paths:
                        for idx, cpath in enumerate(concept_image_paths):
                            if os.path.exists(cpath):
                                arcname = f"concepts/concept_{idx+1:02d}/image.png"
                                archive.write(cpath, arcname)
                                concept_meta = {
                                    "id": f"concept_{idx+1:02d}",
                                    "path": arcname,
                                }
                                if idx < len(state_concepts) and isinstance(state_concepts[idx], dict):
                                    for key in ("id", "prompt", "view_plan", "timestamp", "model_id", "mask_revision"):
                                        if key in state_concepts[idx]:
                                            concept_meta[key] = state_concepts[idx][key]
                                if concept_mask_bytes_list and idx < len(concept_mask_bytes_list) and concept_mask_bytes_list[idx]:
                                    mask_path = f"concepts/concept_{idx+1:02d}/mask.png"
                                    archive.writestr(mask_path, concept_mask_bytes_list[idx])
                                    concept_meta['mask_path'] = mask_path
                                project_json_content["concepts"].append(concept_meta)

                # 4. Current Mesh
                if include_meshes:
                    if mesh_bytes_list or mesh_paths_list:
                        state_meshes = project_state.get("meshes", [])
                        for idx, data in enumerate(mesh_bytes_list or mesh_paths_list):
                            if not data:
                                raise ValueError("Empty mesh in project history")
                            arcname = f"meshes/mesh_{idx+1:02d}/model.glb"
                            if mesh_bytes_list:
                                archive.writestr(arcname, data)
                            else:
                                archive.write(data, arcname)
                            metadata = {"id": f"mesh_{idx+1:02d}", "path": arcname}
                            if idx < len(state_meshes) and isinstance(state_meshes[idx], dict):
                                for key in ("id", "source_concept_id", "timestamp", "label", "vertex_count", "triangle_count", "generation", "camera"):
                                    if key in state_meshes[idx]:
                                        metadata[key] = state_meshes[idx][key]
                            project_json_content["meshes"].append(metadata)
                            for assets, field, filename in (
                                (mesh_edit_bytes_list, "edited_path", "edited.glb"),
                                (mesh_preview_bytes_list, "preview_path", "preview.png"),
                            ):
                                if assets and idx < len(assets) and assets[idx]:
                                    asset_path = f"meshes/mesh_{idx+1:02d}/{filename}"
                                    archive.writestr(asset_path, assets[idx])
                                    metadata[field] = asset_path
                            if metadata["id"] == project_json_content["active_mesh_id"]:
                                if mesh_glb_bytes or mesh_bytes_list:
                                    archive.writestr("sculpt/current.glb", mesh_glb_bytes or data)
                                else:
                                    archive.write(data, 'sculpt/current.glb')
                    elif mesh_glb_bytes:
                        archive.writestr("meshes/mesh_01/model.glb", mesh_glb_bytes)
                        archive.writestr("sculpt/current.glb", mesh_glb_bytes)
                        project_json_content["meshes"].append({
                            "id": "mesh_01",
                            "path": "meshes/mesh_01/model.glb",
                        })
                    elif mesh_glb_path and os.path.exists(mesh_glb_path):
                        archive.write(mesh_glb_path, "meshes/mesh_01/model.glb")
                        archive.write(mesh_glb_path, "sculpt/current.glb")
                        project_json_content["meshes"].append({
                            "id": "mesh_01",
                            "path": "meshes/mesh_01/model.glb",
                        })

                # 5. Sculpt history
                if include_sculpt_history:
                    if sculpt_history_raw:
                        archive.writestr("sculpt/history.jsonl", sculpt_history_raw)
                    elif sculpt_history:
                        history_lines = "\n".join(json.dumps(entry) for entry in sculpt_history)
                        archive.writestr("sculpt/history.jsonl", history_lines)

                # Selections must only reference artifacts actually included in this save.
                for kind in ("concept", "mesh"):
                    entries = project_json_content["concepts" if kind == "concept" else "meshes"]
                    ids = [entry["id"] for entry in entries]
                    if len(ids) != len(set(ids)):
                        raise ValueError(f"Duplicate {kind} IDs")
                    if project_json_content[f"active_{kind}_id"] not in ids:
                        project_json_content[f"active_{kind}_id"] = ids[-1] if ids else None

                # Optional versioned reconstruction state; stream artifacts, never load the cache into RAM.
                if reconstruction_dirs and include_source and include_meshes:
                    from pathlib import Path
                    reconstruction_entries = []
                    for directory in reconstruction_dirs:
                        folder = Path(directory)
                        state_path = folder / "state.json"
                        state = json.loads(state_path.read_text(encoding="utf-8"))
                        identity = str(uuid.UUID(state["reconstruction_id"]))
                        assets = []
                        for artifact in sorted(folder.iterdir()):
                            if artifact.is_file() and artifact.suffix in (".json", ".npz", ".glb", ".png", ".stl") and not artifact.name.startswith("spec-"):
                                entry = f"reconstructions/{identity}/{artifact.name}"
                                archive.write(artifact, entry)
                                assets.append(entry)
                        reconstruction_entries.append({"id": identity, "assets": assets})
                    project_json_content["reconstruction"] = {"schema_version": 1, "entries": reconstruction_entries}

                # A mesh-only save remains usable, but must not advertise resumable
                # reconstruction sources that were deliberately excluded.
                included = {entry["id"] for entry in project_json_content.get("reconstruction", {}).get("entries", [])}
                for mesh in project_json_content["meshes"]:
                    generation = mesh.get("generation")
                    if generation and generation.get("reconstruction_id") not in included:
                        generation = dict(generation)
                        if generation.pop("reconstruction_id", None):
                            generation["reconstruction_sources_included"] = False
                        mesh["generation"] = generation

                # 6. manifest.json and project.json
                cutter = project_state.get('cookie_cutter')
                if cutter is not None:
                    from genie3d_api.cutter_project import validate_cutter_document
                    validate_cutter_document(cutter)
                    assets = cutter_image_bytes_list or []
                    if len(assets) != len(cutter['images']) or any(not data or len(data) > 20 * 1024 * 1024 for data in assets):
                        raise ValueError('Missing or oversized cutter reference image')
                    for entry, data in zip(cutter['images'], assets):
                        archive.writestr(entry['path'], data)
                    project_json_content['cookie_cutter'] = cutter
                    project_json_content['workspace'] = 'cookie-cutter'
                    manifest.setdefault('required_capabilities', {})['cookie_cutter'] = 1
                if any((mesh.get('generation') or {}).get('surface_document') for mesh in project_json_content['meshes']):
                    manifest.setdefault('required_capabilities', {})['surface_controls'] = 1
                archive.writestr("manifest.json", json.dumps(manifest, indent=2))
                archive.writestr("project.json", json.dumps(project_json_content, indent=2))

            # Atomic rename over target destination
            if os.path.exists(destination_path):
                # Atomic replace on Windows/POSIX
                os.replace(temp_file_path, destination_path)
            else:
                shutil.move(temp_file_path, destination_path)

            file_size = os.path.getsize(destination_path)
            return {
                "status": "ok",
                "path": destination_path,
                "size_bytes": file_size,
                "size_mb": round(file_size / (1024 * 1024), 2),
                "manifest": manifest,
            }
        except Exception as e:
            if os.path.exists(temp_file_path):
                try:
                    os.remove(temp_file_path)
                except Exception:
                    pass
            raise RuntimeError(f"Atomic project save failed: {e}")

    @staticmethod
    def load_project(project_file_path: str) -> Dict[str, Any]:
        """
        Validates and loads a Genie3D project container.
        """
        if not os.path.exists(project_file_path):
            raise FileNotFoundError(f"Project file not found: {project_file_path}")

        if not zipfile.is_zipfile(project_file_path):
            raise ValueError(f"Not a valid ZIP container: {project_file_path}")

        with zipfile.ZipFile(project_file_path, "r") as archive:
            names = set(archive.namelist())

            if "manifest.json" not in names:
                raise ValueError("Missing manifest.json in project container.")
            if "project.json" not in names:
                raise ValueError("Missing project.json in project container.")

            manifest_data = json.loads(archive.read("manifest.json").decode("utf-8"))
            project_data = json.loads(archive.read("project.json").decode("utf-8"))
            if manifest_data.get("format") != "Genie3D Project":
                raise ValueError("Unsupported project format")
            if manifest_data.get("format_version") not in (1, CURRENT_FORMAT_VERSION):
                raise ValueError("Unsupported project version; update Genie3D before opening this file")
            required=manifest_data.get('required_capabilities',{})
            if not isinstance(required,dict) or any(type(version)is not int or version<1 or PROJECT_CAPABILITIES.get(key,0)<version for key,version in required.items()):
                raise ValueError('Update Genie3D to preserve the editing features in this project')
            cutter = project_data.get('cookie_cutter')
            if project_data.get('workspace') == 'cookie-cutter' and cutter is None:
                raise ValueError('Missing cookie cutter document')
            if cutter is not None:
                from genie3d_api.cutter_project import validate_cutter_document
                validate_cutter_document(cutter)
                if required.get('cookie_cutter') != 1:
                    raise ValueError('Missing cookie cutter reader capability')
                for entry in cutter['images']:
                    if entry['path'] not in names or not 0 < archive.getinfo(entry['path']).file_size <= 20 * 1024 * 1024:
                        raise ValueError('Missing or oversized cutter reference image')
            reconstruction = project_data.get("reconstruction")
            if reconstruction:
                if reconstruction.get("schema_version") != 1:
                    raise ValueError("Unsupported reconstruction state version")
                for entry in reconstruction.get("entries", []):
                    identity = str(uuid.UUID(entry["id"]))
                    prefix = f"reconstructions/{identity}/"
                    for asset in entry["assets"]:
                        if not asset.startswith(prefix) or "/" in asset[len(prefix):] or "\\" in asset or asset not in names:
                            raise ValueError("Invalid reconstruction artifact")
            multi_sources = project_data.get("multi_sources")
            if multi_sources and isinstance(multi_sources, list):
                for entry in multi_sources:
                    if entry.get("path") and entry["path"] not in names:
                        raise ValueError("Missing multi source asset")
            review = project_data.get("photo_review")
            if review:
                items = review.get("items", [])
                if review.get("schema_version") != 1 or len(items) != len(multi_sources or []) or len(items) > 20:
                    raise ValueError("Unsupported or incomplete photo review")
                ids = set()
                for idx, item in enumerate(items):
                    identity = item.get("id")
                    if not isinstance(identity, str) or not identity or identity in ids or item.get("source_index") != idx:
                        raise ValueError("Invalid photo review identity")
                    ids.add(identity)
                    selected = item.get("selected_path")
                    if (selected and (not selected.startswith("multi/selections/") or selected not in names)) or (item.get("manual") and not selected):
                        raise ValueError("Missing photo selection asset")
            # Version 1 has no source relationships or per-concept masks. Preserve its
            # artifacts and IDs without inventing relationships during migration.
            for kind, collection in (("concept", "concepts"), ("mesh", "meshes")):
                entries = project_data.setdefault(collection, [])
                ids = [entry["id"] for entry in entries]
                if len(ids) != len(set(ids)):
                    raise ValueError(f"Duplicate {kind} IDs")
                for entry in entries:
                    asset_path = entry.get("path") or entry.get("model_path")
                    if not asset_path or asset_path not in names:
                        raise ValueError(f"Missing {kind} asset")
                    if "path" not in entry and "model_path" in entry:
                        entry["path"] = entry["model_path"]
                    for field in ("mask_path", "edited_path", "preview_path"):
                        if entry.get(field) and entry[field] not in names:
                            raise ValueError(f"Missing artifact {field}")
                if project_data.get(f"active_{kind}_id") not in ids:
                    project_data[f"active_{kind}_id"] = ids[-1] if ids else None

            return {
                "manifest": manifest_data,
                "project": project_data,
                "file_entries": list(names),
            }
