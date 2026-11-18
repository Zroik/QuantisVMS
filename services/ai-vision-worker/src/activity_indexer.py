"""Forensic Activity Indexer for Smart Probing (Spec §8.2, Errata E1, Gate G2.6)."""

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from src.classes import PRESET_GROUPS

WEIGHTS: dict[str, float] = {
    "person": 3.0,
    "vehicle": 2.0,
    "pet": 1.0,
    "other": 1.0,
}

# Fast lookup for class categories
_CATEGORY_BY_CLASS_ID: dict[int, str] = {}
for cid in PRESET_GROUPS.get("person", []):
    _CATEGORY_BY_CLASS_ID[cid] = "person"
for cid in PRESET_GROUPS.get("vehicles", []):
    _CATEGORY_BY_CLASS_ID[cid] = "vehicle"
for cid in PRESET_GROUPS.get("pets", []):
    _CATEGORY_BY_CLASS_ID[cid] = "pet"


def get_class_category(class_id: int) -> str:
    """Return 'person', 'vehicle', 'pet', or 'other' based on class ID."""
    return _CATEGORY_BY_CLASS_ID.get(class_id, "other")


def get_class_weight(class_id: int, other_weight: float = 1.0) -> float:
    """Return forensic activity weight per Errata E1 (person=3, vehicle=2, pet=1, other=1)."""
    category = get_class_category(class_id)
    if category == "other":
        return other_weight
    return WEIGHTS[category]


@dataclass
class ActivityWindow:
    """Represents a closed forensic window of duration ACTIVITY_WINDOW_SEC (Spec §8.2)."""

    window_index: int
    start_offset_sec: int
    duration_sec: int
    frames_processed: int
    person_count: int
    vehicle_count: int
    pet_count: int
    other_count: int
    weighted_activity_score: float
    window_start_ts: float = 0.0

    def to_db_payload(self, recording_id: int, segment_index: int = 0) -> dict[str, Any]:
        """Format dictionary for MySQL upsert into recording_activity_windows table."""
        return {
            "recording_id": recording_id,
            "segment_index": segment_index,
            "window_index": self.window_index,
            "start_offset_sec": self.start_offset_sec,
            "person_count": self.person_count,
            "vehicle_count": self.vehicle_count,
            "pet_count": self.pet_count,
            "other_count": self.other_count,
            "frames_processed": self.frames_processed,
            "weighted_activity_score": self.weighted_activity_score,
        }


class ActivityIndexer:
    """
    Accumulates frame detection counts into aligned forensic activity windows.
    Windows are aligned to multiples of window_duration_sec (Spec §8.2).
    """

    def __init__(
        self,
        window_duration_sec: int = 20,
        other_weight: float = 1.0,
        recording_start_ts: float | None = None,
        person_weight: float = 3.0,
        vehicle_weight: float = 2.0,
        pet_weight: float = 1.0,
    ) -> None:
        self.window_duration_sec = window_duration_sec
        self.person_weight = person_weight
        self.vehicle_weight = vehicle_weight
        self.pet_weight = pet_weight
        self.other_weight = other_weight
        self.recording_start_ts = recording_start_ts

        self._first_window_start: float | None = None
        self._current_window_start: float | None = None
        self._frames_processed: int = 0
        self._person_count: int = 0
        self._vehicle_count: int = 0
        self._pet_count: int = 0
        self._other_count: int = 0
        self._weighted_score: float = 0.0

    def set_weights(
        self,
        person_weight: float | None = None,
        vehicle_weight: float | None = None,
        pet_weight: float | None = None,
        other_weight: float | None = None,
    ) -> None:
        """Dynamically update forensic activity weights from system_config."""
        if person_weight is not None:
            self.person_weight = max(0.0, float(person_weight))
        if vehicle_weight is not None:
            self.vehicle_weight = max(0.0, float(vehicle_weight))
        if pet_weight is not None:
            self.pet_weight = max(0.0, float(pet_weight))
        if other_weight is not None:
            self.other_weight = max(0.0, float(other_weight))

    def set_recording_start_ts(self, recording_start_ts: float | None) -> None:
        """Update the active recording start timestamp used to compute relative offsets."""
        self.recording_start_ts = recording_start_ts

    def get_window_start(self, timestamp: float) -> float:
        """Calculate the aligned start timestamp for a given wall-clock timestamp."""
        return math.floor(timestamp / self.window_duration_sec) * self.window_duration_sec

    def get_window_index(self, timestamp: float, recording_start_ts: float = 0.0) -> int:
        """Calculate the 0-based integer window index relative to recording start."""
        elapsed = max(0.0, timestamp - recording_start_ts)
        return int(elapsed // self.window_duration_sec)

    def _close_current_window(self) -> ActivityWindow | None:
        """Close the active window and return the ActivityWindow instance with relative offsets."""
        if self._current_window_start is None:
            return None

        epoch_start = float(self._current_window_start)
        if self.recording_start_ts is not None:
            base_ts = float(self.recording_start_ts)
        elif epoch_start >= 1_000_000_000.0:
            base_ts = float(self._first_window_start if self._first_window_start is not None else epoch_start)
        else:
            base_ts = 0.0

        rel_offset_sec = max(0, int(epoch_start - base_ts))
        rel_window_index = int(rel_offset_sec // self.window_duration_sec)

        window = ActivityWindow(
            window_index=rel_window_index,
            start_offset_sec=rel_offset_sec,
            duration_sec=self.window_duration_sec,
            frames_processed=self._frames_processed,
            person_count=self._person_count,
            vehicle_count=self._vehicle_count,
            pet_count=self._pet_count,
            other_count=self._other_count,
            weighted_activity_score=self._weighted_score,
            window_start_ts=epoch_start,
        )

        # Reset counters
        self._frames_processed = 0
        self._person_count = 0
        self._vehicle_count = 0
        self._pet_count = 0
        self._other_count = 0
        self._weighted_score = 0.0
        self._current_window_start = None

        return window

    def add_frame(
        self,
        timestamp: float,
        detections: Sequence[dict[str, Any]],
    ) -> list[ActivityWindow]:
        """
        Record detections for a frame at given timestamp.
        Returns any closed ActivityWindow objects if this frame pushed past window boundary.
        """
        closed_windows: list[ActivityWindow] = []
        aligned_start = self.get_window_start(timestamp)

        if self._first_window_start is None:
            self._first_window_start = aligned_start

        if self._current_window_start is None:
            self._current_window_start = aligned_start
        elif aligned_start > self._current_window_start:
            # Current window closed
            closed = self._close_current_window()
            if closed is not None:
                closed_windows.append(closed)
            self._current_window_start = aligned_start

        # Accumulate detections in current window
        self._frames_processed += 1
        for det in detections:
            cls_id = int(det.get("cls", 0))
            category = get_class_category(cls_id)

            if category == "person":
                self._person_count += 1
                weight = self.person_weight
            elif category == "vehicle":
                self._vehicle_count += 1
                weight = self.vehicle_weight
            elif category == "pet":
                self._pet_count += 1
                weight = self.pet_weight
            else:
                self._other_count += 1
                weight = self.other_weight

            self._weighted_score += weight

        return closed_windows

    def check_closed_windows(self, current_timestamp: float) -> list[ActivityWindow]:
        """Check if time has advanced past the current window end without new frames."""
        if self._current_window_start is None:
            return []

        if current_timestamp >= self._current_window_start + self.window_duration_sec:
            closed = self._close_current_window()
            return [closed] if closed is not None else []

        return []

    def flush_current_window(self) -> ActivityWindow | None:
        """Close and return the currently open window.

        Used on shutdown so a partial window is not silently dropped from the
        forensic index (Spec §8.2).
        """
        return self._close_current_window()
