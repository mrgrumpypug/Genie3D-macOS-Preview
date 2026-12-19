use std::sync::Mutex;

#[derive(Default)]
pub struct MeshState {
    pub positions: Vec<f32>,
    pub indices: Vec<u32>,
}

pub struct AppState {
    pub mesh: Mutex<Option<MeshState>>,
}

#[tauri::command]
pub fn init_mesh(state: tauri::State<'_, AppState>, positions: Vec<f32>, indices: Vec<u32>) {
    let mut mesh = state.mesh.lock().unwrap();
    *mesh = Some(MeshState { positions, indices });
}

#[tauri::command]
pub fn set_indices(state: tauri::State<'_, AppState>, indices: Vec<u32>) {
    let mut mesh_guard = state.mesh.lock().unwrap();
    if let Some(mesh) = mesh_guard.as_mut() {
        mesh.indices = indices;
    }
}

#[tauri::command]
pub fn erase(state: tauri::State<'_, AppState>, px: f32, py: f32, pz: f32, local_r_sq: f32) -> Result<Vec<u32>, String> {
    let mut mesh_guard = state.mesh.lock().unwrap();
    let mesh = mesh_guard.as_mut().ok_or("Mesh not initialized")?;

    let pos = &mesh.positions;
    let mut to_erase = std::collections::HashSet::new();

    // Find vertices to erase
    for i in 0..(pos.len() / 3) {
        let idx3 = i * 3;
        let dx = pos[idx3] - px;
        let dy = pos[idx3 + 1] - py;
        let dz = pos[idx3 + 2] - pz;
        if dx * dx + dy * dy + dz * dz < local_r_sq {
            to_erase.insert(i as u32);
        }
    }

    if to_erase.is_empty() {
        return Ok(mesh.indices.clone());
    }

    // Filter indices
    let mut new_indices = Vec::with_capacity(mesh.indices.len());
    let mut i = 0;
    while i < mesh.indices.len() {
        let a = mesh.indices[i];
        let b = mesh.indices[i + 1];
        let c = mesh.indices[i + 2];

        if !to_erase.contains(&a) && !to_erase.contains(&b) && !to_erase.contains(&c) {
            new_indices.push(a);
            new_indices.push(b);
            new_indices.push(c);
        }
        i += 3;
    }

    // Update state
    mesh.indices = new_indices.clone();

    Ok(new_indices)
}

#[tauri::command]
pub fn save_mesh(format: String, data: Vec<u8>, suggested_name: Option<String>) -> Result<String, String> {
    let ext = match format.as_str() {
        "glb" => "glb",
        "obj" => "obj",
        "stl" => "stl",
        _ => return Err("Invalid format".into()),
    };
    
    let default_name = suggested_name.unwrap_or_else(|| "model".to_string());
    
    let filter_name = format!("{} 3D Model", ext.to_uppercase());
    
    let path = rfd::FileDialog::new()
        .add_filter(&filter_name, &[ext])
        .set_file_name(&format!("{}.{}", default_name, ext))
        .save_file();
        
    if let Some(p) = path {
        std::fs::write(&p, data).map_err(|e| e.to_string())?;
        Ok(p.to_string_lossy().into_owned())
    } else {
        Err("Cancelled".into())
    }
}
