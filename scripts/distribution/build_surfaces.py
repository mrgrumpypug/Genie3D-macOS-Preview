"""Reproduce the bounded native surface adapters, using provisioned pinned sources."""
import argparse
from pathlib import Path
import shutil
import subprocess
from scripts.distribution.stage_surfaces import ROOT,stage


def build(destination=None):
    sources=ROOT/'output/experiments/surface-sources-v1'
    if not (sources/'quadfit'/'UPSTREAM.json').is_file():
        raise RuntimeError('Provision pinned source first: python -m scripts.diagnostics.provision_surface_sources --help')
    cargo=shutil.which('cargo')
    if not cargo:raise RuntimeError('Install the Rust toolchain before building the standalone geometry adapter')
    cmake=shutil.which('cmake')
    if not cmake:
        vswhere=Path('C:/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe')
        if vswhere.is_file():
            folder=subprocess.check_output([vswhere,'-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'],text=True).strip()
            candidate=Path(folder)/'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe'
            if candidate.is_file():cmake=str(candidate)
    if not cmake:raise RuntimeError('Install CMake and the MSVC x64 build tools before building the fitting adapter')
    subprocess.run([cargo,'build','--release','--locked','--manifest-path',str(ROOT/'tools/surface-kernel/Cargo.toml')],check=True,cwd=ROOT)
    binary=ROOT/'output/experiments/surface-fit-build'
    subprocess.run([cmake,'-S',str(ROOT/'tools/surface-fit'),'-B',str(binary),'-A','x64',f'-DSURFACE_SOURCES={sources.as_posix()}'],check=True,cwd=ROOT)
    subprocess.run([cmake,'--build',str(binary),'--config','Release','--parallel','2'],check=True,cwd=ROOT)
    if destination:stage(Path(destination))


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--stage',help='Optional fresh runtime destination inside the workspace');args=parser.parse_args()
    build(args.stage)
