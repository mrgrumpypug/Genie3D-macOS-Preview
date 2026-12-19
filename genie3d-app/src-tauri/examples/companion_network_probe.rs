// Read-only assessment: no mappings, listeners, certificates or firewall changes.
fn main() {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let result = runtime.block_on(app_lib::companion_network::assess());
    println!("{}", serde_json::to_string(&result).unwrap());
}
