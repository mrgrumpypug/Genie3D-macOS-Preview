"""Startup script for a new Houdini session launched by Genie 3D."""
import os

import hou

hou.hipFile.importFBX(os.environ["GENIE_FBX_PATH"])
