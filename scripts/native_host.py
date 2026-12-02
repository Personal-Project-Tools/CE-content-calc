"""Native Messaging host entrypoint invoked by Chrome via scripts/native_host.bat."""

from pathlib import Path
import sys

_SRC_DIR = Path(__file__).resolve().parents[1] / "src"
if str(_SRC_DIR) not in sys.path:
    sys.path.insert(0, str(_SRC_DIR))

from ce_content_calc.native_host import main


if __name__ == "__main__":
    raise SystemExit(main())
