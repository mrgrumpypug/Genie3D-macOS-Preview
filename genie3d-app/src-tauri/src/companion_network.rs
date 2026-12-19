//! Local gateway operations only. No public IP lookup, rendezvous or relay.
use std::{net::{IpAddr, Ipv4Addr, SocketAddr}, time::Duration};
use igd_next::{aio::{Gateway, Provider, tokio::{Tokio, search_gateway}}, SearchOptions, GatewayIpVersion,
    PortMappingEntry, PortMappingProtocol, GetGenericPortMappingEntryError};
use serde::{Deserialize, Serialize};

pub const LEASE_SECONDS: u32 = 1800;
pub const UNAVAILABLE_REASON: &str = "A direct connection isn’t available on this network.";
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRoute { pub local_ip: Ipv4Addr, pub gateway_ip: Ipv4Addr }
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Assessment { pub available: bool, pub reason: String }
pub struct Network { pub gateway: Gateway<Tokio>, pub local_ip: Ipv4Addr, pub public_ip: Ipv4Addr }

#[derive(Default)]
pub struct ProbeGuard {
    failed: Option<(LocalRoute, std::time::Instant)>,
}
impl ProbeGuard {
    pub fn allow(&self, route: LocalRoute, now: std::time::Instant, cooldown: Duration) -> bool {
        !matches!(self.failed, Some((previous, at)) if previous == route && now.saturating_duration_since(at) < cooldown)
    }
    pub fn record_failure(&mut self, route: LocalRoute, now: std::time::Instant) {
        self.failed = Some((route, now));
    }
    pub fn clear(&mut self) {
        self.failed = None;
    }
}

// Conservative routability classification, including shared carrier NAT and documentation ranges.
pub fn public_v4(ip: Ipv4Addr) -> bool {
    let [a,b,c,_] = ip.octets();
    !(a == 0 || a == 10 || a == 127 || a >= 224 || (a == 100 && (64..=127).contains(&b))
      || (a == 169 && b == 254) || (a == 172 && (16..=31).contains(&b))
      || (a == 192 && b == 168) || (a == 192 && b == 0 && (c == 0 || c == 2))
      || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
      || (a == 203 && b == 0 && c == 113) || (a == 192 && b == 88 && c == 99))
}

#[cfg(windows)]
pub async fn local_route() -> Result<LocalRoute, String> {
    // Fixed read-only script. No user input, router credentials or third-party network calls.
    let script = r#"$ErrorActionPreference='Stop'; $routes=@(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Where-Object {$_.NextHop -ne '0.0.0.0'} | Sort-Object @{Expression={$_.RouteMetric + $_.InterfaceMetric}}); if($routes.Count -eq 0){throw 'No default route'}; $route=$routes[0]; $address=Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 | Where-Object {$_.AddressState -eq 'Preferred' -and -not $_.SkipAsSource} | Select-Object -First 1; if(-not $address){throw 'No local address'}; @{localIp=$address.IPAddress; gatewayIp=$route.NextHop}|ConvertTo-Json -Compress"#;
    let output = tokio::time::timeout(Duration::from_secs(15), tokio::process::Command::new("powershell.exe")
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(0x08000000).kill_on_drop(true).output()).await
        .map_err(|_| "Network assessment timed out. Retry after reconnecting.")?
        .map_err(|_| "Windows network assessment is unavailable.")?;
    if !output.status.success() || output.stdout.len() > 4096 { return Err("No usable network connection was found.".into()); }
    let route: LocalRoute = serde_json::from_slice(&output.stdout).map_err(|_| "Could not read the network connection.")?;
    if route.local_ip.is_unspecified() || route.local_ip.is_loopback() || route.gateway_ip.is_unspecified() || route.gateway_ip.is_loopback() {
        return Err("No usable network connection was found.".into());
    }
    Ok(route)
}
#[cfg(not(windows))]
pub async fn local_route() -> Result<LocalRoute, String> { Err("Automatic desktop connection setup currently requires Windows.".into()) }

static PROBE_GUARD: std::sync::Mutex<ProbeGuard> = std::sync::Mutex::new(ProbeGuard { failed: None });

pub async fn discover() -> Result<Network, String> {
    let route = local_route().await?;
    let now = std::time::Instant::now();
    {
        let guard = PROBE_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.allow(route, now, Duration::from_secs(30)) {
            return Err(UNAVAILABLE_REASON.into());
        }
    }
    let result = async {
        let mut options = SearchOptions::default();
        options.bind_addr = SocketAddr::new(route.local_ip.into(), 0);
        options.gateway_ip_version = GatewayIpVersion::V4;
        options.timeout = Some(Duration::from_secs(5));
        let gateway = search_gateway(options).await.map_err(|_| UNAVAILABLE_REASON.to_string())?;
        if gateway.addr.ip() != IpAddr::V4(route.gateway_ip) { return Err(UNAVAILABLE_REASON.into()); }
        let external = gateway.get_external_ip().await.map_err(|_| UNAVAILABLE_REASON.to_string())?;
        let IpAddr::V4(public_ip) = external else { return Err(UNAVAILABLE_REASON.into()) };
        if !public_v4(public_ip) { return Err(UNAVAILABLE_REASON.into()); }
        Ok(Network { gateway, local_ip: route.local_ip, public_ip })
    }.await;
    let mut guard = PROBE_GUARD.lock().unwrap_or_else(|e| e.into_inner());
    if result.is_ok() { guard.clear(); } else { guard.record_failure(route, std::time::Instant::now()); }
    result
}

pub async fn assess() -> Assessment {
    match discover().await {
        Ok(_) => Assessment { available: true, reason: "Gateway found. Direct reachability has not yet been verified.".into() },
        Err(reason) => Assessment { available: false, reason },
    }
}

#[derive(Clone)]
pub struct Lease {
    pub protocol: PortMappingProtocol, pub external_port: u16, pub local: SocketAddr, pub description: String,
}
impl Lease {
    pub fn owns(&self, entry: &PortMappingEntry) -> bool {
        entry.protocol == self.protocol && entry.external_port == self.external_port
            && entry.internal_port == self.local.port() && entry.internal_client.parse::<IpAddr>().ok() == Some(self.local.ip())
            && entry.port_mapping_description == self.description && entry.remote_host.is_empty()
    }
    async fn entry<P: Provider>(&self, gateway: &Gateway<P>) -> Result<Option<PortMappingEntry>, String> {
        tokio::time::timeout(Duration::from_secs(10), async {
            for index in 0..256 {
                match gateway.get_generic_port_mapping_entry(index).await {
                    Ok(entry) if entry.external_port == self.external_port && entry.protocol == self.protocol => return Ok(Some(entry)),
                    Ok(_) => {},
                    Err(GetGenericPortMappingEntryError::SpecifiedArrayIndexInvalid) => return Ok(None),
                    Err(_) => return Err("Router mapping ownership cannot be verified. Automatic setup is unavailable.".into()),
                }
            }
            Err("Router mapping inventory exceeds the automatic setup limit.".into())
        }).await.map_err(|_| "Router mapping inspection timed out.".to_string())?
    }
    pub async fn acquire<P: Provider>(&self, gateway: &Gateway<P>) -> Result<(), String> {
        if let Some(entry) = self.entry(gateway).await? {
            if !self.owns(&entry) { return Err("The connection port is already in use.".into()); }
        }
        // Never request an infinite lease, including when the gateway rejects finite leases.
        let result = gateway.add_port(self.protocol, self.external_port, self.local, LEASE_SECONDS, &self.description).await;
        if result.is_err() {
            // A lost response may still have created the mapping. Delete only after ownership proof.
            let _ = self.release(gateway).await;
            return Err("This network did not accept a temporary direct connection.".into());
        }
        let verified = self.entry(gateway).await;
        if matches!(&verified, Ok(Some(entry)) if self.owns(entry) && entry.enabled && entry.lease_duration > 0 && entry.lease_duration <= LEASE_SECONDS) { return Ok(()); }
        let _ = self.release(gateway).await;
        Err("The temporary connection could not be verified.".into())
    }
    pub async fn release<P: Provider>(&self, gateway: &Gateway<P>) -> Result<(), String> {
        match self.entry(gateway).await? {
            Some(entry) if self.owns(&entry) => gateway.remove_port(self.protocol, self.external_port).await.map_err(|_| "Connection cleanup was not acknowledged; its temporary lease may remain until expiry.".into()),
            _ => Ok(()), // The gateway may have reassigned this port; never delete another owner's entry.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_carrier_private_reserved_and_documentation_addresses() {
        for ip in ["0.1.2.3", "10.2.3.4", "100.64.1.1", "100.127.255.255", "127.0.0.1", "169.254.1.1", "172.31.1.1", "192.168.1.1", "192.0.2.1", "198.19.0.1", "198.51.100.2", "203.0.113.1", "224.0.0.1", "255.255.255.255"] { assert!(!public_v4(ip.parse().unwrap()), "{ip}"); }
        assert!(public_v4("8.8.8.8".parse().unwrap()));
    }
    #[test]
    fn cleanup_requires_exact_owner_destination_protocol_and_port() {
        let lease = Lease { protocol: PortMappingProtocol::TCP, external_port: 5393, local: "192.168.1.2:5393".parse().unwrap(), description: "Genie3D-test-owner".into() };
        let mut entry = PortMappingEntry { remote_host: "".into(), external_port: 5393, protocol: PortMappingProtocol::TCP, internal_port: 5393, internal_client: "192.168.1.2".into(), enabled: true, port_mapping_description: lease.description.clone(), lease_duration: 1800 };
        assert!(lease.owns(&entry));
        entry.internal_client = "192.168.1.3".into(); assert!(!lease.owns(&entry));
        entry.internal_client = "192.168.1.2".into(); entry.port_mapping_description = "another-app".into(); assert!(!lease.owns(&entry));
        entry.port_mapping_description = lease.description.clone(); entry.protocol = PortMappingProtocol::UDP; assert!(!lease.owns(&entry));
        entry.protocol = PortMappingProtocol::TCP; entry.remote_host = "8.8.8.8".into(); assert!(!lease.owns(&entry));
    }
    #[test]
    fn probe_guard_suppresses_repeated_unchanged_failures_until_route_changes_or_cooldown_expires() {
        let mut guard = ProbeGuard::default();
        let route_a = LocalRoute { local_ip: "192.168.1.10".parse().unwrap(), gateway_ip: "192.168.1.1".parse().unwrap() };
        let route_b = LocalRoute { local_ip: "192.168.2.10".parse().unwrap(), gateway_ip: "192.168.2.1".parse().unwrap() };
        let now = std::time::Instant::now();
        assert!(guard.allow(route_a, now, Duration::from_secs(30)));
        guard.record_failure(route_a, now);
        assert!(!guard.allow(route_a, now + Duration::from_secs(5), Duration::from_secs(30)));
        assert!(guard.allow(route_b, now + Duration::from_secs(5), Duration::from_secs(30)));
        assert!(guard.allow(route_a, now + Duration::from_secs(31), Duration::from_secs(30)));
    }
}
