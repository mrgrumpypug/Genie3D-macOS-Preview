"""Package a Windows x64 Tauri release and an inventory-verified bootstrap."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from xml.sax.saxutils import escape, quoteattr
import zipfile

from verify_stage import verify


ROOT = Path(__file__).resolve().parents[2]
ICONS = ROOT / "genie3d-app" / "src-tauri" / "icons"
EXPECTED = {"Genie3D.exe", "AppxManifest.xml", "python/python.exe",
            "payload/distribution/runtime-lock.json", "payload/distribution/model-lock.json"}
IDENTITY = "Genie3D.DecemberAlpha"
DISPLAY_NAME = "Genie 3D"


def manifest(
    publisher: str,
    version: str,
    *,
    identity_name: str = IDENTITY,
    display_name: str = DISPLAY_NAME,
    publisher_display_name: str = DISPLAY_NAME,
) -> str:
    return f"""<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
    xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
    xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
    IgnorableNamespaces="uap rescap">
  <Identity Name={quoteattr(identity_name)} Publisher={quoteattr(publisher)}
    Version={quoteattr(version)} ProcessorArchitecture="x64"/>
  <Properties>
    <DisplayName>{escape(display_name)}</DisplayName>
    <PublisherDisplayName>{escape(publisher_display_name)}</PublisherDisplayName>
    <Logo>Assets/StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.26100.0"/>
  </Dependencies>
  <Resources><Resource Language="en-us"/></Resources>
  <Applications>
    <Application Id="Genie3D" Executable="Genie3D.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName={quoteattr(display_name)} Description="Turn photos into 3D models"
        BackgroundColor="transparent" Square150x150Logo="Assets/Square150x150Logo.png"
        Square44x44Logo="Assets/Square44x44Logo.png"/>
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust"/></Capabilities>
</Package>
"""


def sdk_tool(name: str) -> Path:
    kit = Path(os.environ["ProgramFiles(x86)"]) / "Windows Kits" / "10" / "bin"
    tools = sorted(kit.glob(f"10.*/x64/{name}.exe"), key=lambda path: tuple(map(int, path.parent.parent.name.split("."))))
    if not tools:
        raise FileNotFoundError(f"{name}.exe was not found in the Windows SDK.")
    return tools[-1]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", type=Path, required=True)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--publisher", default="CN=Genie 3D Preview")
    parser.add_argument("--identity-name", default=IDENTITY, help="MSIX package identity name")
    parser.add_argument("--display-name", default=DISPLAY_NAME, help="Name shown to the user")
    parser.add_argument("--publisher-display-name", default=DISPLAY_NAME, help="Name shown for the publisher")
    parser.add_argument("--version", default="0.1.0.0")
    parser.add_argument("--certificate-thumbprint", help="Trusted code-signing certificate in CurrentUser/My")
    parser.add_argument("--timestamp-url", help="Issuer's RFC 3161 timestamp service for certificate signing")
    args = parser.parse_args()
    if args.timestamp_url and not args.certificate_thumbprint:
        parser.error("--timestamp-url requires --certificate-thumbprint")

    stage = args.stage.resolve(strict=True)
    executable = args.executable.resolve(strict=True)
    output = args.output.resolve()
    if output.suffix.lower() != ".msix" or output.exists():
        parser.error("--output must be a new .msix file")
    verify(stage)
    output.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="genie-msix-", dir=output.parent) as temp:
        folder = Path(temp) / "package"
        assets = folder / "Assets"
        assets.mkdir(parents=True)
        shutil.copy2(executable, folder / "Genie3D.exe")
        for directory in ("payload", "python"):
            shutil.copytree(stage / directory, folder / directory)
        for name in ("StoreLogo.png", "Square150x150Logo.png", "Square44x44Logo.png"):
            shutil.copy2(ICONS / name, assets / name)
        package_manifest = manifest(
            args.publisher,
            args.version,
            identity_name=args.identity_name,
            display_name=args.display_name,
            publisher_display_name=args.publisher_display_name,
        )
        (folder / "AppxManifest.xml").write_text(package_manifest, encoding="utf-8")
        package = Path(temp) / "Genie3D.msix"
        result = subprocess.run([sdk_tool("makeappx"), "pack", "/d", folder, "/p", package],
                                capture_output=True, text=True, errors="replace")
        if result.returncode:
            raise RuntimeError(f"MakeAppx failed:\n{result.stdout[-4000:]}\n{result.stderr[-2000:]}")
        if args.certificate_thumbprint:
            signtool = sdk_tool("signtool")
            sign = [signtool, "sign", "/fd", "SHA256", "/sha1", args.certificate_thumbprint]
            verify_signature = [signtool, "verify", "/pa"]
            if args.timestamp_url:
                sign += ["/tr", args.timestamp_url, "/td", "SHA256"]
                verify_signature.append("/tw")
            subprocess.run([*sign, package], check=True)
            subprocess.run([*verify_signature, package], check=True)
        with zipfile.ZipFile(package) as archive:
            expected = EXPECTED | {"AppxSignature.p7x"} if args.certificate_thumbprint else EXPECTED
            missing = expected - set(archive.namelist())
            if missing:
                raise ValueError(f"Package is missing required files: {sorted(missing)}")
        package.rename(output)

    with output.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    print(json.dumps({"bytes": output.stat().st_size, "sha256": digest,
                      "signed": bool(args.certificate_thumbprint), "file": str(output)}))


if __name__ == "__main__":
    main()
