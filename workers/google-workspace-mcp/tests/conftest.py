import sys
from pathlib import Path

# Tests import the Worker modules from src/ (and the upstream copied there by prepare.sh).
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
