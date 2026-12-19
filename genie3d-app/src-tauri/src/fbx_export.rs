//! Static binary FBX 7.4 export. No Python, SDK installation or model runtime.
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Deserialize)]
pub struct FbxMesh {
    name: String,
    #[serde(default, rename = "materialName")]
    material_name: Option<String>,
    positions: Vec<f64>,
    normals: Vec<f64>,
    #[serde(default)]
    uvs: Vec<f64>,
    #[serde(default)]
    colors: Vec<f64>,
    indices: Vec<i32>,
    color: [f64; 3],
    opacity: f64,
    #[serde(default)]
    roughness: Option<f64>,
    #[serde(default)]
    metalness: Option<f64>,
    #[serde(default)]
    texture: Option<String>,
    #[serde(default, rename = "wrapS")]
    wrap_s: i32,
    #[serde(default, rename = "wrapT")]
    wrap_t: i32,
}

#[derive(Serialize)]
pub struct ExportResult {
    status: &'static str,
    path: String,
    size_bytes: u64,
    duration_sec: f64,
}

enum Prop {
    Bool(bool),
    Int(i32),
    Long(i64),
    Double(f64),
    Str(String),
    Raw(Vec<u8>),
    Ints(Vec<i32>),
    Doubles(Vec<f64>),
}
use Prop::*;
struct Node {
    name: &'static str,
    props: Vec<Prop>,
    children: Vec<Node>,
}
fn n(name: &'static str, props: Vec<Prop>, children: Vec<Node>) -> Node {
    Node {
        name,
        props,
        children,
    }
}
fn s(value: &str) -> Prop {
    Str(value.to_owned())
}
fn leaf(name: &'static str, value: Prop) -> Node {
    n(name, vec![value], vec![])
}
fn property(name: &str, kind: &str, values: Vec<Prop>) -> Node {
    let subtype = match kind {
        "double" => "Number",
        "int" => "Integer",
        _ => "",
    };
    let flags = if kind.starts_with("Lcl ") { "A" } else { "" };
    let mut props = vec![s(name), s(kind), s(subtype), s(flags)];
    props.extend(values);
    n("P", props, vec![])
}
fn io<T>(result: std::io::Result<T>) -> Result<T, String> {
    result.map_err(|e| e.to_string())
}
fn u32le<W: Write>(out: &mut W, value: usize) -> Result<(), String> {
    let value = u32::try_from(value).map_err(|_| "FBX 7.4 file exceeds the 4 GiB format limit")?;
    io(out.write_all(&value.to_le_bytes()))
}

impl Node {
    // Write directly to disk and backpatch offsets: do not retain a second FBX byte buffer.
    fn write<W: Write + Seek>(&self, out: &mut W) -> Result<(), String> {
        let start = io(out.stream_position())?;
        io(out.write_all(&[0; 13]))?;
        io(out.write_all(self.name.as_bytes()))?;
        let props_start = io(out.stream_position())?;
        for prop in &self.props {
            match prop {
                Bool(v) => {
                    io(out.write_all(b"C"))?;
                    io(out.write_all(&[u8::from(*v)]))?;
                }
                Int(v) => {
                    io(out.write_all(b"I"))?;
                    io(out.write_all(&v.to_le_bytes()))?;
                }
                Long(v) => {
                    io(out.write_all(b"L"))?;
                    io(out.write_all(&v.to_le_bytes()))?;
                }
                Double(v) => {
                    io(out.write_all(b"D"))?;
                    io(out.write_all(&v.to_le_bytes()))?;
                }
                Str(v) => {
                    io(out.write_all(b"S"))?;
                    u32le(out, v.len())?;
                    io(out.write_all(v.as_bytes()))?;
                }
                Raw(v) => {
                    io(out.write_all(b"R"))?;
                    u32le(out, v.len())?;
                    io(out.write_all(v))?;
                }
                Ints(v) => {
                    io(out.write_all(b"i"))?;
                    u32le(out, v.len())?;
                    u32le(out, 0)?;
                    u32le(out, v.len() * 4)?;
                    for value in v {
                        io(out.write_all(&value.to_le_bytes()))?;
                    }
                }
                Doubles(v) => {
                    io(out.write_all(b"d"))?;
                    u32le(out, v.len())?;
                    u32le(out, 0)?;
                    u32le(out, v.len() * 8)?;
                    for value in v {
                        io(out.write_all(&value.to_le_bytes()))?;
                    }
                }
            }
        }
        let props_len = io(out.stream_position())? - props_start;
        for child in &self.children {
            child.write(out)?;
        }
        if !self.children.is_empty() {
            io(out.write_all(&[0; 13]))?;
        }
        let end = io(out.stream_position())?;
        io(out.seek(SeekFrom::Start(start)))?;
        u32le(out, end as usize)?;
        u32le(out, self.props.len())?;
        u32le(out, props_len as usize)?;
        io(out.write_all(&[self.name.len() as u8]))?;
        io(out.seek(SeekFrom::Start(end)))?;
        Ok(())
    }
}

fn layer(name: &'static str, mapping: &str, data: &'static str, values: Vec<f64>) -> Node {
    n(
        name,
        vec![Int(0)],
        vec![
            leaf("Version", Int(101)),
            leaf("Name", s("")),
            leaf("MappingInformationType", s(mapping)),
            leaf("ReferenceInformationType", s("Direct")),
            leaf(data, Doubles(values)),
        ],
    )
}

fn validate(mesh: &FbxMesh) -> Result<(), String> {
    let count = mesh.positions.len() / 3;
    if count < 3
        || mesh.positions.len() % 3 != 0
        || mesh.indices.is_empty()
        || mesh.indices.len() % 3 != 0
    {
        return Err("FBX requires nonempty triangle meshes".into());
    }
    if mesh.normals.len() != count * 3
        || (!mesh.uvs.is_empty() && mesh.uvs.len() != count * 2)
        || (!mesh.colors.is_empty() && mesh.colors.len() != count * 4)
    {
        return Err("FBX vertex attribute counts do not match".into());
    }
    if mesh
        .indices
        .iter()
        .any(|&i| i < 0 || i as usize >= count || i == i32::MAX)
    {
        return Err("FBX triangle index is out of range".into());
    }
    if mesh
        .positions
        .iter()
        .chain(&mesh.normals)
        .chain(&mesh.uvs)
        .chain(&mesh.colors)
        .chain(&mesh.color)
        .chain(std::iter::once(&mesh.opacity))
        .any(|v| !v.is_finite())
    {
        return Err("FBX contains nonfinite coordinates or material values".into());
    }
    Ok(())
}

fn write_scene<W: Write + Seek>(
    out: &mut W,
    meshes: Vec<FbxMesh>,
    units: &str,
) -> Result<(), String> {
    let (scale, unit) = match units {
        "mm" => (1000., 0.1),
        "cm" => (100., 1.),
        "m" => (1., 100.),
        "in" => (100. / 2.54, 2.54),
        _ => return Err("Unsupported FBX units".into()),
    };
    if meshes.is_empty() {
        return Err("No mesh to export".into());
    }
    for mesh in &meshes {
        validate(mesh)?;
        if mesh.positions.iter().any(|v| !(v * scale).is_finite()) {
            return Err("FBX coordinates overflow selected units".into());
        }
    }
    io(out.write_all(b"Kaydara FBX Binary  \0\x1a\0"))?;
    io(out.write_all(&7400u32.to_le_bytes()))?;
    n(
        "FBXHeaderExtension",
        vec![],
        vec![
            leaf("FBXHeaderVersion", Int(1003)),
            leaf("FBXVersion", Int(7400)),
            leaf("Creator", s("Genie 3D Rust exporter")),
        ],
    )
    .write(out)?;
    n(
        "GlobalSettings",
        vec![],
        vec![
            leaf("Version", Int(1000)),
            n(
                "Properties70",
                vec![],
                vec![
                    property("UpAxis", "int", vec![Int(1)]),
                    property("UpAxisSign", "int", vec![Int(1)]),
                    property("FrontAxis", "int", vec![Int(2)]),
                    property("FrontAxisSign", "int", vec![Int(1)]),
                    property("CoordAxis", "int", vec![Int(0)]),
                    property("CoordAxisSign", "int", vec![Int(1)]),
                    property("UnitScaleFactor", "double", vec![Double(unit)]),
                    property("OriginalUnitScaleFactor", "double", vec![Double(unit)]),
                ],
            ),
        ],
    )
    .write(out)?;
    n(
        "Documents",
        vec![],
        vec![
            leaf("Count", Int(1)),
            n(
                "Document",
                vec![Long(1), s("Scene"), s("Scene")],
                vec![n("Properties70", vec![], vec![]), leaf("RootNode", Long(0))],
            ),
        ],
    )
    .write(out)?;
    n("References", vec![], vec![]).write(out)?;
    // Definitions declare each object class for DCC readers that preallocate from this table.
    let textured = meshes.iter().filter(|m| m.texture.is_some()).count();
    let mut types = vec![
        leaf("Version", Int(100)),
        leaf("Count", Int((meshes.len() * 3 + textured * 2) as i32)),
    ];
    for (kind, count) in [
        ("Model", meshes.len()),
        ("Geometry", meshes.len()),
        ("Material", meshes.len()),
        ("Texture", textured),
        ("Video", textured),
    ] {
        if count > 0 {
            types.push(n(
                "ObjectType",
                vec![s(kind)],
                vec![leaf("Count", Int(count as i32))],
            ));
        }
    }
    n("Definitions", vec![], types).write(out)?;
    let mut objects = vec![];
    let mut connections = vec![];
    for (i, mesh) in meshes.into_iter().enumerate() {
        let id = 100 + i as i64 * 10;
        let connect = |a, b| n("C", vec![s("OO"), Long(a), Long(b)], vec![]);
        connections.extend([
            connect(id, id + 1),
            connect(id + 1, 0),
            connect(id + 2, id + 1),
        ]);
        let mut indices = mesh.indices;
        for triangle in indices.chunks_exact_mut(3) {
            triangle[2] = -triangle[2] - 1;
        }
        let mut elements = vec!["LayerElementNormal", "LayerElementMaterial"];
        let mut geometry = vec![
            leaf("GeometryVersion", Int(124)),
            leaf(
                "Vertices",
                Doubles(mesh.positions.into_iter().map(|v| v * scale).collect()),
            ),
            leaf("PolygonVertexIndex", Ints(indices)),
            layer("LayerElementNormal", "ByVertice", "Normals", mesh.normals),
            n(
                "LayerElementMaterial",
                vec![Int(0)],
                vec![
                    leaf("Version", Int(101)),
                    leaf("Name", s("")),
                    leaf("MappingInformationType", s("AllSame")),
                    leaf("ReferenceInformationType", s("IndexToDirect")),
                    leaf("Materials", Ints(vec![0])),
                ],
            ),
        ];
        if !mesh.uvs.is_empty() {
            elements.push("LayerElementUV");
            geometry.push(layer("LayerElementUV", "ByVertice", "UV", mesh.uvs));
        }
        if !mesh.colors.is_empty() {
            elements.push("LayerElementColor");
            geometry.push(layer(
                "LayerElementColor",
                "ByVertice",
                "Colors",
                mesh.colors,
            ));
        }
        let mut layers = vec![leaf("Version", Int(100))];
        for kind in elements {
            layers.push(n(
                "LayerElement",
                vec![],
                vec![leaf("Type", s(kind)), leaf("TypedIndex", Int(0))],
            ));
        }
        geometry.push(n("Layer", vec![Int(0)], layers));
        objects.push(n(
            "Geometry",
            vec![
                Long(id),
                s(&format!("{}\0\x01Geometry", mesh.name)),
                s("Mesh"),
            ],
            geometry,
        ));
        objects.push(n(
            "Model",
            vec![
                Long(id + 1),
                s(&format!("{}\0\x01Model", mesh.name)),
                s("Mesh"),
            ],
            vec![
                leaf("Version", Int(232)),
                n(
                    "Properties70",
                    vec![],
                    vec![
                        property(
                            "Lcl Translation",
                            "Lcl Translation",
                            vec![Double(0.), Double(0.), Double(0.)],
                        ),
                        property(
                            "Lcl Rotation",
                            "Lcl Rotation",
                            vec![Double(0.), Double(0.), Double(0.)],
                        ),
                        property(
                            "Lcl Scaling",
                            "Lcl Scaling",
                            vec![Double(1.), Double(1.), Double(1.)],
                        ),
                    ],
                ),
                leaf("Shading", Bool(true)),
                leaf("Culling", s("CullingOff")),
            ],
        ));
        let mat_slot_name = mesh
            .material_name
            .as_deref()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or(&mesh.name);
        let roughness = mesh.roughness.unwrap_or(0.55).clamp(0.0, 1.0);
        let metalness = mesh.metalness.unwrap_or(0.05).clamp(0.0, 1.0);
        let shininess = ((1.0 - roughness).powi(2) * 96.0 + 2.0).clamp(2.0, 100.0);
        let specular_factor = ((1.0 - roughness * 0.7) * 0.6 + metalness * 0.4).clamp(0.05, 1.0);
        objects.push(n(
            "Material",
            vec![
                Long(id + 2),
                s(&format!("{mat_slot_name}\0\x01Material")),
                s(""),
            ],
            vec![
                leaf("Version", Int(102)),
                leaf("ShadingModel", s("phong")),
                leaf("MultiLayer", Int(0)),
                n(
                    "Properties70",
                    vec![],
                    vec![
                        property(
                            "DiffuseColor",
                            "Color",
                            mesh.color.into_iter().map(Double).collect(),
                        ),
                        property("DiffuseFactor", "Number", vec![Double(1.)]),
                        property(
                            "SpecularColor",
                            "Color",
                            vec![Double(0.85), Double(0.85), Double(0.85)],
                        ),
                        property("SpecularFactor", "Number", vec![Double(specular_factor)]),
                        property("ShininessExponent", "Number", vec![Double(shininess)]),
                        property("ReflectionFactor", "Number", vec![Double(metalness)]),
                        property(
                            "TransparencyFactor",
                            "Number",
                            vec![Double(1. - mesh.opacity.clamp(0., 1.))],
                        ),
                    ],
                ),
            ],
        ));
        if let Some(texture) = mesh.texture {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&texture)
                .map_err(|_| "Invalid FBX texture encoding")?;
            if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err("FBX texture must be a PNG".into());
            }
            let filename = format!("base_color_{i}.png");
            objects.push(n(
                "Video",
                vec![
                    Long(id + 3),
                    s(&format!("Texture{i}\0\x01Video")),
                    s("Clip"),
                ],
                vec![
                    leaf("Type", s("Clip")),
                    n(
                        "Properties70",
                        vec![],
                        vec![property("Path", "KString", vec![s(&filename)])],
                    ),
                    leaf("Filename", s(&filename)),
                    leaf("RelativeFilename", s(&filename)),
                    leaf("Content", Raw(bytes)),
                ],
            ));
            objects.push(n(
                "Texture",
                vec![Long(id + 4), s(&format!("Texture{i}\0\x01Texture")), s("")],
                vec![
                    leaf("Type", s("TextureVideoClip")),
                    leaf("Version", Int(202)),
                    leaf("TextureName", s(&format!("Texture{i}\0\x01Texture"))),
                    leaf("Media", s(&format!("Texture{i}\0\x01Video"))),
                    leaf("FileName", s(&filename)),
                    leaf("RelativeFilename", s(&filename)),
                    n("ModelUVTranslation", vec![Double(0.), Double(0.)], vec![]),
                    n("ModelUVScaling", vec![Double(1.), Double(1.)], vec![]),
                    leaf("Texture_Alpha_Source", s("None")),
                    n("Cropping", vec![Int(0), Int(0), Int(0), Int(0)], vec![]),
                ],
            ));
            if let Some(texture_node) = objects.last_mut() {
                texture_node.children.push(n(
                    "Properties70",
                    vec![],
                    vec![
                        property("WrapModeU", "enum", vec![Int(mesh.wrap_s)]),
                        property("WrapModeV", "enum", vec![Int(mesh.wrap_t)]),
                    ],
                ));
            }
            connections.push(connect(id + 3, id + 4));
            connections.push(n(
                "C",
                vec![s("OP"), Long(id + 4), Long(id + 2), s("DiffuseColor")],
                vec![],
            ));
        }
    }
    n("Objects", vec![], objects).write(out)?;
    n("Connections", vec![], connections).write(out)?;
    n("Takes", vec![], vec![leaf("Current", s(""))]).write(out)?;
    io(out.write_all(&[0; 13]))?;
    // Standard FBX footer magic, alignment, version and reserved bytes.
    io(out.write_all(&[
        0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26,
        0x7e,
    ]))?;
    io(out.write_all(&[0; 4]))?;
    let padding = 16 - io(out.stream_position())? % 16;
    io(out.write_all(&vec![0; padding as usize]))?;
    io(out.write_all(&7400u32.to_le_bytes()))?;
    io(out.write_all(&[0; 120]))?;
    io(out.write_all(&[
        0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29,
        0x0b,
    ]))
}

fn export(
    meshes: Vec<FbxMesh>,
    destination: String,
    units: String,
    unique: bool,
) -> Result<ExportResult, String> {
    let start = Instant::now();
    let requested = Path::new(&destination);
    if requested
        .extension()
        .and_then(|v| v.to_str())
        .map(|v| !v.eq_ignore_ascii_case("fbx"))
        .unwrap_or(true)
    {
        return Err("FBX destination must end in .fbx".into());
    }
    let target = if requested.is_absolute() {
        requested.to_owned()
    } else {
        PathBuf::from(crate::native_dialogs::get_default_paths().exports_dir).join(requested)
    };
    let parent = target.parent().ok_or("Invalid FBX destination")?;
    io(fs::create_dir_all(parent))?;
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let temp = parent.join(format!(
        ".genie-fbx-{:032x}.tmp",
        u128::from_le_bytes(random)
    ));
    let result = (|| {
        let mut file = BufWriter::new(io(OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp))?);
        write_scene(&mut file, meshes, &units)?;
        io(file.flush())?;
        io(file.get_ref().sync_all())?;
        let size_bytes = io(file.get_ref().metadata())?.len();
        drop(file);
        let target = if unique {
            crate::creative_handoff::publish_new(&temp, &target)?
        } else {
            io(fs::rename(&temp, &target))?;
            target
        };
        Ok(ExportResult {
            status: "completed",
            path: target.to_string_lossy().into_owned(),
            size_bytes,
            duration_sec: start.elapsed().as_secs_f64(),
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[tauri::command]
pub async fn export_fbx(
    meshes: Vec<FbxMesh>,
    destination: String,
    units: String,
    unique: Option<bool>,
) -> Result<ExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || export(meshes, destination, units, unique.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn triangle() -> FbxMesh {
        FbxMesh {
            name: "Triangle".into(),
            material_name: Some("Mat_Painted_Metal".into()),
            positions: vec![0., 0., 0., 1., 0., 0., 0., 1., 0.],
            normals: vec![0., 0., 1., 0., 0., 1., 0., 0., 1.],
            uvs: vec![0., 0., 1., 0., 0., 1.],
            colors: vec![],
            indices: vec![0, 1, 2],
            color: [0.2, 0.4, 0.6],
            opacity: 1.,
            roughness: Some(0.2),
            metalness: Some(0.8),
            texture: None,
            wrap_s: 0,
            wrap_t: 0,
        }
    }
    #[test]
    fn rejects_invalid_input() {
        let mut mesh = triangle();
        mesh.indices[2] = 3;
        assert!(validate(&mesh).is_err());
        mesh.indices[2] = 2;
        mesh.positions[0] = f64::NAN;
        assert!(validate(&mesh).is_err());
        let mut out = std::io::Cursor::new(Vec::new());
        assert!(write_scene(&mut out, vec![], "m").is_err());
        assert!(write_scene(&mut out, vec![triangle()], "feet").is_err());
    }
    #[test]
    fn writes_roundtrip_fixture_and_preserves_existing_on_failure() {
        let dir = std::env::temp_dir().join(format!("genie-fbx-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("roundtrip.fbx");
        fs::write(&path, b"previous export").unwrap();
        assert!(export(vec![], path.to_string_lossy().into_owned(), "m".into(), false).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"previous export");
        let unique = export(vec![triangle()], path.to_string_lossy().into_owned(), "cm".into(), true).unwrap();
        assert_eq!(Path::new(&unique.path), dir.join("roundtrip_2.fbx"));
        assert_eq!(fs::read(&path).unwrap(), b"previous export");
        let result = export(
            vec![triangle()],
            path.to_string_lossy().into_owned(),
            "cm".into(),
            false,
        )
        .unwrap();
        assert!(result.size_bytes > 1000);
        let bytes = fs::read(&path).unwrap();
        assert!(bytes.starts_with(b"Kaydara FBX Binary"));
        assert_eq!((bytes.len() - 140) % 16, 0);
        assert_eq!(
            &bytes[bytes.len() - 140..bytes.len() - 136],
            &7400u32.to_le_bytes()
        );
        // Explicit output path allows the independent JS FBXLoader test to read these exact bytes.
        if let Ok(output) = std::env::var("GENIE_FBX_TEST_OUTPUT") {
            if let Ok(input) = std::env::var("GENIE_FBX_TEST_INPUT") {
                let meshes: Vec<FbxMesh> =
                    serde_json::from_slice(&fs::read(input).unwrap()).unwrap();
                export(meshes, output, "cm".into(), false).unwrap();
            } else {
                fs::copy(&path, output).unwrap();
            }
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
