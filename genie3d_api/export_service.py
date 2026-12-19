import math
import os
import tempfile
import time
import zipfile
import json
from pathlib import Path
from typing import Dict, Any, Optional


def write_3mf(mesh, path: str, units: str) -> None:
    """Write a standard geometry/units 3MF package without optional lxml."""
    unit = {"mm": "millimeter", "cm": "centimeter", "m": "meter", "in": "inch"}[units]
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as package:
        package.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')
        package.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        with package.open("3D/3dmodel.model", "w") as model:
            model.write(f'<?xml version="1.0" encoding="UTF-8"?><model unit="{unit}" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>'.encode())
            for x, y, z in mesh.vertices:
                model.write(f'<vertex x="{x:.9g}" y="{y:.9g}" z="{z:.9g}"/>'.encode())
            model.write(b'</vertices><triangles>')
            for a, b, c in mesh.faces:
                model.write(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>'.encode())
            model.write(b'</triangles></mesh></object></resources><build><item objectid="1"/></build></model>')


def auto_level_to_bed(mesh, source_y_up: bool = True) -> None:
    """
    Preserve the authored pose while preparing a mesh for a Z-up print bed.

    glTF has a defined Y-up coordinate system, so convert it deterministically
    rather than guessing from bounding-box proportions. Organic/generated meshes
    rarely have one reliable support facet; aligning a convex-hull face can tip an
    otherwise upright character. Auto-level therefore only converts axes, centers
    the footprint, and grounds the lowest point at Z=0.
    """
    import trimesh

    if source_y_up:
        mesh.apply_transform(
            trimesh.transformations.rotation_matrix(
                math.pi / 2,
                [1, 0, 0],
            )
        )

    min_z = mesh.bounds[0, 2]
    center_xy = (mesh.bounds[0, :2] + mesh.bounds[1, :2]) / 2.0
    mesh.apply_translation([-center_xy[0], -center_xy[1], -min_z])


class ExportService:
    @staticmethod
    def export_geometry(
        input_mesh_path: str,
        output_format: str,
        destination_path: str,
        units: str = "mm",
        apply_transforms: bool = True,
        repair_mesh: bool = True,
        auto_level: bool = False,
    ) -> Dict[str, Any]:
        """
        Loads geometry, optionally performs manifold repair/normalization,
        scales coordinates per units, and exports to destination format.
        """
        if not os.path.exists(input_mesh_path):
            raise FileNotFoundError(f"Source mesh not found: {input_mesh_path}")

        fmt = output_format.lower().strip(".")
        supported = {"glb", "gltf", "stl", "obj", "3mf", "ply"}
        if fmt not in supported:
            raise ValueError(f"Unsupported export format '{output_format}'. Supported: {supported}")

        start_time = time.time()

        import trimesh

        from genie3d_api.surfaces.document import load_mesh, METADATA_KEY, calibration_meters
        is_glb=os.path.splitext(input_mesh_path)[1].lower()=='.glb'
        surface_data=None
        if is_glb:
            data=Path(input_mesh_path).read_bytes()
            if data[:4]==b'glTF' and len(data)>=20:
                header=json.loads(data[20:20+int.from_bytes(data[12:16],'little')])
                records=[header]+header.get('nodes',[])+header.get('meshes',[])+header.get('scenes',[])
                if any(isinstance(record.get('extras'),dict) and METADATA_KEY in record['extras'] for record in records):surface_data=data
            data=None
        # Keep existing exports on their established loader. Surface documents
        # additionally require parent-node extras and canonical coordinates.
        mesh = load_mesh(surface_data) if surface_data is not None else trimesh.load(input_mesh_path, force="mesh")
        surface=mesh.metadata.get(METADATA_KEY)
        # Native GLB keeps its canonical document and coordinates together. Mesh
        # exports bake physical calibration into the selected output units.
        native_surface=surface is not None and fmt=='glb'

        # 1. Auto-level / orient for 3D printing build plate if requested
        if auto_level and apply_transforms and fmt in ("stl", "3mf", "obj"):
            source_y_up = os.path.splitext(input_mesh_path)[1].lower() in (".glb", ".gltf")
            auto_level_to_bed(mesh, source_y_up=source_y_up)

        # 2. Scale units if needed
        # Assuming internal units are normalized meters or generic units
        scale_map = {
            "mm": 1000.0,
            "cm": 100.0,
            "m": 1.0,
            "in": 1.0 / .0254,
        }
        scale_factor = scale_map.get(units.lower(), 1.0)
        if surface and surface['calibration']['unit']!='model':scale_factor*=calibration_meters(surface)
        if scale_factor != 1.0 and apply_transforms and not native_surface:
            mesh.apply_scale(scale_factor)
        if surface and not native_surface:mesh.metadata.pop(METADATA_KEY,None)

        # 3. Repair non-manifold geometry if requested
        if repair_mesh and not native_surface:
            try:
                trimesh.repair.fix_normals(mesh)
                trimesh.repair.fill_holes(mesh)
                trimesh.repair.fix_inversion(mesh)
            except Exception as repair_err:
                print(f"Warning during mesh repair: {repair_err}")

        # 4. Export to destination
        dest_dir = os.path.dirname(os.path.abspath(destination_path))
        os.makedirs(dest_dir, exist_ok=True)

        # Preserve an existing export if conversion or writing fails.
        handle, temporary_path = tempfile.mkstemp(prefix=".genie-export-", suffix=f".{fmt}", dir=dest_dir)
        os.close(handle)
        try:
            if fmt == "3mf":
                write_3mf(mesh, temporary_path, units)
            else:
                with open(temporary_path, "wb") as output:
                    mesh.export(file_obj=output, file_type=fmt)
            if os.path.getsize(temporary_path) == 0:
                raise ValueError("Exporter produced an empty file.")
            os.replace(temporary_path, destination_path)
        finally:
            if os.path.exists(temporary_path):
                os.unlink(temporary_path)

        elapsed = time.time() - start_time
        file_size = os.path.getsize(destination_path)

        return {
            "status": "completed",
            "path": destination_path,
            "format": fmt.upper(),
            "size_bytes": file_size,
            "size_mb": round(file_size / (1024 * 1024), 2),
            "duration_sec": round(elapsed, 2),
            "is_watertight": getattr(mesh, "is_watertight", False),
            "vertex_count": len(mesh.vertices),
            "face_count": len(mesh.faces),
        }
