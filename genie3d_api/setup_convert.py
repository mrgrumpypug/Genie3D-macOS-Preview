"""Convert one hash-verified official checkpoint in a disposable CPU process."""
import os
import sys
from pathlib import Path


def main():
    import torch
    from safetensors.torch import save_file
    source, destination = map(Path, sys.argv[1:])
    temporary = destination.with_name(destination.name + '.converting')
    checkpoint = torch.load(source, map_location='cpu', weights_only=True, mmap=True)
    tensors = {f'{section}.{name}': value for section, state in checkpoint.items()
               for name, value in state.items() if isinstance(value, torch.Tensor)}
    if not all(any(name.startswith(section + '.') for name in tensors) for section in ('model', 'vae', 'conditioner')):
        raise ValueError('Official checkpoint sections are incomplete')
    # safetensors0.8 writes tensor pointers without constructing a full second byte copy.
    save_file(tensors, temporary)
    os.replace(temporary, destination)


if __name__ == '__main__':
    main()
