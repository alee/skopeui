"""Run inside the pinned API image, using its request model and FastAPI app."""

import json
import sys
from pathlib import Path

from pydantic import ValidationError

from app.main import app
from app.schemas.timeseries import TimeseriesRequest

fixture = json.loads(Path("/cases.json").read_text())
for case in fixture["cases"]:
    try:
        TimeseriesRequest.model_validate(
            {**fixture["request"], "selected_area": case["geometry"]}
        )
        accepted = True
    except ValidationError as exc:
        if not all(error["loc"][0] == "selected_area" for error in exc.errors()):
            raise
        accepted = False
    if accepted != case["accepted"]:
        raise ValueError(f"API geometry contract mismatch: {case['name']}")

json.dump(app.openapi(), sys.stdout, sort_keys=True)
