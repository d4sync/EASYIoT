"""Violet / LLM context: devices are described by room (node name) + storey read from the zone.

Convention (same as the 3D view, decided 2026-12-03): "floor" or no "floor" word = ground floor,
"floor1" = first floor above the ground ("lầu 1"), "floor2" = "lầu 2"…; "garden" = garden.
"""

from __future__ import annotations

from types import SimpleNamespace

from easyiot import llm
from easyiot.core.entities import Entity


def _ent(eid: str, name: str, node_id: int, node_name: str, zone: str, mid: int) -> Entity:
    return Entity(entity_id=eid, name=name, kind="light", aliases=[], voice_enabled=True,
                  confirm_required=False, node_id=node_id, node_name=node_name, zone=zone,
                  mac=f"00:00:00:00:00:{node_id:02x}", ch_id=1, ch_type=1, type_name="digital_out",
                  options={}, metrics={"state": mid})


class _State:
    def __init__(self, values: dict[int, float]) -> None:
        self.values = values
        self.nodes: dict[int, object] = {}

    def get(self, mid: int):
        return SimpleNamespace(value=self.values[mid]) if mid in self.values else None


def _registry(*ents: Entity):
    return SimpleNamespace(by_id={e.entity_id: e for e in ents})


def test_floor_of_follows_the_3d_convention():
    assert llm.floor_of("") == 0
    assert llm.floor_of("Phòng khách") == 0
    assert llm.floor_of("floor") == 0
    assert llm.floor_of("floor1") == 1
    assert llm.floor_of("Floor 2") == 2
    assert llm.floor_of("FLOOR3") == 3
    assert llm.floor_of("garden floor3") == 3
    assert llm.floor_of("vuông") == 0  # not a "floor"/garden word
    assert llm.floor_name(0) == "tầng trệt" and llm.floor_name(1) == "lầu 1"


def test_two_rooms_on_the_same_storey_stay_apart():
    bed = _ent("floor1.den", "Đèn", 2, "Phòng ngủ", "floor1", 10)
    office = _ent("floor1.den_2", "Đèn", 5, "Phòng làm việc", "floor1", 11)
    living = _ent("phong_khach.den", "Đèn", 1, "Phòng khách", "Phòng khách", 12)
    reg = _registry(bed, office, living)
    assert llm.place(bed, True) == "Phòng ngủ, lầu 1"
    assert llm.place(living, True) == "Phòng khách, tầng trệt"
    ctx = llm.context_text(reg, _State({10: 1, 11: 0, 12: 1})).splitlines()
    # one line per room, ground floor first, the two "floor1" rooms are not merged
    assert ctx[0] == "Phòng khách, tầng trệt: Đèn: BẬT"
    assert sorted(ctx[1:]) == ["Phòng làm việc, lầu 1: Đèn: TẮT", "Phòng ngủ, lầu 1: Đèn: BẬT"]
    desc = llm.tool_declarations(reg)[0]["description"]
    assert "floor1.den = Đèn (Phòng ngủ, lầu 1)" in desc
    assert "floor1.den_2 = Đèn (Phòng làm việc, lầu 1)" in desc


def test_single_storey_house_has_no_storey_words():
    a = _ent("phong_khach.den", "Đèn", 1, "Phòng khách", "Phòng khách", 1)
    b = _ent("vuon.bom", "Máy bơm", 4, "Vườn", "garden", 2)
    reg = _registry(a, b)
    assert not llm.is_multi_storey(list(reg.by_id.values()))
    assert llm.place(a, False) == "Phòng khách"
    assert llm.place(b, False) == "Vườn"  # node name already says garden
    c = _ent("x.bom", "Máy bơm", 6, "Sân sau", "garden floor2", 3)
    assert llm.place(c, True) == "Sân sau, khu vườn, lầu 2"
    d = _ent("y.den", "Đèn", 7, "Phòng ngủ", "Khu A floor1", 4)
    assert llm.place(d, True) == "Phòng ngủ, Khu A, lầu 1"  # extra zone text is kept


def test_violet_prompt_lists_room_and_storey(tmp_path):
    from easyiot.assistant.violet import Violet

    bed = _ent("floor1.den", "Đèn", 2, "Phòng ngủ", "floor1", 10)
    living = _ent("phong_khach.den", "Đèn", 1, "Phòng khách", "", 12)
    v = Violet.__new__(Violet)  # only the prompt builder is exercised
    v.registry, v.state, v.tz = _registry(bed, living), _State({}), "Asia/Ho_Chi_Minh"
    p = v.system_prompt()
    assert "- floor1.den: Đèn (Phòng ngủ, lầu 1)" in p
    assert "- phong_khach.den: Đèn (Phòng khách, tầng trệt)" in p
    assert "Nhà có nhiều tầng" in p
    assert p.index("phong_khach.den: Đèn") < p.index("floor1.den: Đèn")  # ground floor listed first
