"""One-time setup for the optional "add colors" restoration fix (issue #7). No PyTorch needed.

Usage: cd recollectd && uv run python scripts/fetch_colorizer.py [models_dir]
  models_dir defaults to /media/storage/recollect/models/colorization

Downloads the ECCV16 colorization weights by Richard Zhang, Phillip Isola and Alexei Efros ("Colorful Image
Colorization", BSD-2-Clause, github.com/richzhang/colorization), about 129 MB, checks the sha256, and rewrites them as
eccv16.onnx (about 129 MB) for onnxruntime. The download is a PyTorch file: it is read with a pickle loader that only
accepts the few names a plain tensor dictionary uses, so nothing in the file can run code. Delete the .pth afterwards
if you like; recollectd only reads the .onnx.
"""
import collections
import io
import pickle
import struct
import sys
import urllib.request
from hashlib import sha256
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

URL = "https://colorizers.s3.us-east-2.amazonaws.com/colorization_release_v2-9b330a0b.pth"
SHA256 = "9b330a0bae53f4ded77b1e23defbf78beaa09c10ebc4c4999e8e4f4a160b93f9"
DTYPES = {"FloatStorage": np.float32, "LongStorage": np.int64}


class _Storage:
    def __init__(self, dtype):
        self.dtype, self.data = dtype, None


def _rebuild(storage, offset, size, stride, *_):
    return ("tensor", storage, offset, tuple(size), tuple(stride))


class _Unpickler(pickle.Unpickler):
    """Only what a legacy PyTorch state dict needs; anything else is refused."""
    def __init__(self, f, storages):
        super().__init__(f)
        self.storages = storages

    def find_class(self, module, name):
        if (module, name) == ("collections", "OrderedDict"):
            return collections.OrderedDict
        if (module, name) == ("torch._utils", "_rebuild_tensor_v2"):
            return _rebuild
        if module == "torch" and name in DTYPES:
            return name
        raise pickle.UnpicklingError(f"refusing {module}.{name}")

    def persistent_load(self, pid):
        kind, stype, key, _location, _numel = pid[:5]
        if kind != "storage" or stype not in DTYPES:
            raise pickle.UnpicklingError(f"unexpected storage {pid!r}")
        return self.storages.setdefault(key, _Storage(DTYPES[stype]))


def load_state_dict(raw: bytes) -> dict[str, np.ndarray]:
    """Reads PyTorch's legacy (pre-1.6, non-zip) format without torch."""
    f = io.BytesIO(raw)
    safe = lambda: _Unpickler(f, {}).load()  # noqa: E731  header pickles hold only numbers and dicts
    safe(), safe(), safe()  # magic number, protocol version, sys info
    storages: dict[str, _Storage] = {}
    state = _Unpickler(f, storages).load()
    for key in safe():
        s = storages[key]
        (n,) = struct.unpack("<q", f.read(8))
        s.data = np.frombuffer(f.read(n * np.dtype(s.dtype).itemsize), dtype=s.dtype)
    out = {}
    for name, (_, s, offset, size, stride) in state.items():
        item = s.data.itemsize
        out[name] = np.lib.stride_tricks.as_strided(s.data[offset:], size, [x * item for x in stride]).copy()
    return out


# (sequential block, [(layer index, kind, stride, dilation)]); every conv is followed by ReLU, a block ends in BatchNorm
_C = lambda i, s=1, d=1: (i, "conv", s, d)  # noqa: E731
BLOCKS = [
    ("model1", [_C(0), _C(2, 2)], 4), ("model2", [_C(0), _C(2, 2)], 4),
    ("model3", [_C(0), _C(2), _C(4, 2)], 6), ("model4", [_C(0), _C(2), _C(4)], 6),
    ("model5", [_C(0, 1, 2), _C(2, 1, 2), _C(4, 1, 2)], 6), ("model6", [_C(0, 1, 2), _C(2, 1, 2), _C(4, 1, 2)], 6),
    ("model7", [_C(0), _C(2), _C(4)], 6),
]


def build_onnx(sd: dict[str, np.ndarray]) -> onnx.ModelProto:
    """ECCVGenerator as ONNX. Input `l`: (L - 50) / 100, shape 1x1xHxW (H, W divisible by 8).
    Output `ab`: a and b over 110, at a quarter of the input size (the caller scales and resizes)."""
    nodes, inits = [], []
    x = "l"

    def w(name):
        inits.append(numpy_helper.from_array(sd[name].astype(np.float32), name))
        return name

    def op(kind, ins, **attrs):
        out = f"t{len(nodes)}"
        nodes.append(helper.make_node(kind, ins, [out], **attrs))
        return out

    def conv(prefix, k, s=1, d=1, relu=True):
        pad = d * (k // 2)
        y = op("Conv", [x, w(prefix + ".weight"), w(prefix + ".bias")], kernel_shape=[k, k], strides=[s, s],
               dilations=[d, d], pads=[pad] * 4)
        return op("Relu", [y]) if relu else y

    for block, convs, bn in BLOCKS:
        for i, _, s, d in convs:
            x = conv(f"{block}.{i}", 3, s, d)
        p = f"{block}.{bn}"
        x = op("BatchNormalization", [x, w(p + ".weight"), w(p + ".bias"), w(p + ".running_mean"),
                                      w(p + ".running_var")], epsilon=1e-5)
    x = op("ConvTranspose", [x, w("model8.0.weight"), w("model8.0.bias")], kernel_shape=[4, 4], strides=[2, 2],
           pads=[1, 1, 1, 1])
    x = op("Relu", [x])
    x = conv("model8.2", 3)
    x = conv("model8.4", 3)
    x = conv("model8.6", 1, relu=False)
    x = op("Softmax", [x], axis=1)
    nodes.append(helper.make_node("Conv", [x, w("model_out.weight")], ["ab"], kernel_shape=[1, 1]))
    g = helper.make_graph(nodes, "eccv16", [helper.make_tensor_value_info("l", TensorProto.FLOAT, [1, 1, None, None])],
                          [helper.make_tensor_value_info("ab", TensorProto.FLOAT, [1, 2, None, None])], inits)
    m = helper.make_model(g, opset_imports=[helper.make_opsetid("", 13)])
    m.ir_version = 8
    onnx.checker.check_model(m)
    return m


def main(dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    pth, out = dest / URL.rsplit("/", 1)[1], dest / "eccv16.onnx"
    if not pth.exists():
        print(f"downloading {URL} (about 129 MB) to {pth}")
        urllib.request.urlretrieve(URL, pth)
    raw = pth.read_bytes()
    if sha256(raw).hexdigest() != SHA256:
        raise SystemExit(f"{pth}: sha256 does not match; delete it and run again")
    onnx.save(build_onnx(load_state_dict(raw)), out)
    print(f"wrote {out} ({out.stat().st_size / 1e6:.0f} MB). Restart recollectd to use it.")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/media/storage/recollect/models/colorization"))
