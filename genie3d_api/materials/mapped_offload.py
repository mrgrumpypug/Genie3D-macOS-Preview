"""Frozen serial offload retaining original CPU (including mmap) tensor storage.

Native CPU offload copies each finished CUDA block into a new CPU allocation.
For a large checkpoint that gradually replaces file-backed storage with retained
anonymous RAM. Restore the original CPU views instead: inference never updates
weights. This changes placement/lifetime only, without dtype or math changes.
"""
from contextlib import contextmanager
import os


@contextmanager
def mapped_cpu_offload(model, blocks, device, enabled=True):
    if not enabled:
        yield
        return
    import torch
    if any(parameter.requires_grad for parameter in model.parameters()):
        raise ValueError('Mapped offload requires frozen inference parameters')
    blocks = tuple(blocks)
    selected = {id(block) for block in blocks}
    if (len(selected) != len(blocks) or not selected <= {id(module) for module in model.modules()}
            or any(id(child) in selected for block in blocks for child in tuple(block.modules())[1:])):
        raise ValueError('Offload blocks must be distinct nonoverlapping model submodules')
    # Keep detached CPU storage references before .to(cuda) changes Parameter.data.
    original = {}
    for module in model.modules():
        values = {}
        for kind, collection in (('parameter', module._parameters), ('buffer', module._buffers)):
            for name, tensor in collection.items():
                if tensor is not None:
                    if tensor.device.type != 'cpu':
                        raise ValueError('Mapped offload must start with CPU parameters and buffers')
                    values[kind, name] = tensor.detach()
        original[id(module)] = values
    parameter_owners = {}
    for block in blocks:
        for parameter in block.parameters():
            previous = parameter_owners.setdefault(id(parameter), id(block))
            if previous != id(block):
                raise ValueError('Offload blocks cannot share parameter objects')

    def restore(module):
        for member in module.modules():
            for (kind, name), tensor in original[id(member)].items():
                if kind == 'parameter':
                    member._parameters[name].data = tensor
                else:
                    member._buffers[name] = tensor

    def move_resident(module):
        if id(module) in selected:
            return
        module._apply(lambda tensor: tensor.to(device=device), recurse=False)
        for child in module.children():
            move_resident(child)

    def onload(module, _args):
        if torch.is_grad_enabled():
            raise RuntimeError('Mapped offload requires inference_mode or no_grad')
        if os.environ.get('GENIE_MATERIAL_PROFILE') == '1':
            size = sum(value.numel()*value.element_size() for value in module.parameters())
            print(f'[Mapped offload] onload {type(module).__name__}, weights={size/2**20:.1f}MiB, cuda={torch.cuda.memory_allocated()/2**20:.1f}MiB', flush=True)
        module.to(device=device)
        if os.environ.get('GENIE_MATERIAL_PROFILE') == '1':
            print(f'[Mapped offload] ready {type(module).__name__}, cuda={torch.cuda.memory_allocated()/2**20:.1f}MiB', flush=True)

    def offload(module, _args, _result):
        restore(module)
        if os.environ.get('GENIE_MATERIAL_PROFILE') == '1':
            print(f'[Mapped offload] restored {type(module).__name__}, cuda={torch.cuda.memory_allocated()/2**20:.1f}MiB', flush=True)

    handles = []
    try:
        for block in blocks:
            handles.append(block.register_forward_pre_hook(onload))
            handles.append(block.register_forward_hook(offload, always_call=True))
        move_resident(model)
        if os.environ.get('GENIE_MATERIAL_PROFILE') == '1':
            print(f'[Mapped offload] resident setup complete for {type(model).__name__}, cuda={torch.cuda.memory_allocated()/2**20:.1f}MiB', flush=True)
        yield
    finally:
        for handle in handles:
            handle.remove()
        restore(model)
        # Clear our references; the model retains the original CPU tensor views.
        original.clear()

