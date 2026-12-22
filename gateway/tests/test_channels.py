import pytest

from easyiot.channels.model import ConfigError, NodeSettings, build_blob, slugify, validate
from easyiot.defs import load_defs
from easyiot.radio.frame import unpack_body

D = load_defs()


def ch(ch_id, type_, pins, options=None, name="X", kind=None):
    e = {"name": name}
    if kind:
        e["kind"] = kind
    return {"ch_id": ch_id, "type": type_, "pins": pins, "options": options or {}, "entity": e}


def errors(cfg, rsv=()):
    with pytest.raises(ConfigError) as ei:
        validate(D, cfg, list(rsv))
    return " | ".join(ei.value.errors)


def test_valid_config_fills_defaults():
    out = validate(D, {"channels": [ch(1, "digital_out", [16], name="Đèn"),
                                    ch(2, "switch_in", [17], {"tg": 1}, name="Nút")]}, [])
    assert out[0]["options"] == {"al": 0, "def": 0, "mx": 0, "oo": 0}
    assert out[1]["options"]["tg"] == 1
    assert out[0]["entity"]["kind"] == "light"


def test_forbidden_and_reserved_pins():
    assert "GPIO0" in errors({"channels": [ch(1, "digital_out", [0])]})
    assert "GPIO35" in errors({"channels": [ch(1, "digital_out", [35])]})
    assert "LED/nút" in errors({"channels": [ch(1, "digital_out", [48])]}, rsv=[48])


def test_adc_must_be_adc1():
    assert "ADC1" in errors({"channels": [ch(1, "soil_cap", [11])]})
    validate(D, {"channels": [ch(1, "soil_cap", [4])]}, [])


def test_duplicate_pin_and_id():
    e = errors({"channels": [ch(1, "digital_out", [16]), ch(1, "digital_out", [16])]})
    assert "trùng ch_id" in e and "đã dùng" in e


def test_switch_target_must_be_output():
    assert "tg=3" in errors({"channels": [ch(1, "switch_in", [17], {"tg": 3}),
                                          ch(3, "dht20", [8, 9])]})


def test_two_dht20_same_bus_rejected():
    assert "I2C bus 0" in errors({"channels": [ch(1, "dht20", [8, 9]), ch(2, "dht20", [10, 11])]})


def test_disabled_type_and_bad_option():
    assert "chưa được hỗ trợ" in errors({"channels": [ch(1, "rs485_bus", [1, 2, 4])]})
    assert "ngoài miền" in errors({"channels": [ch(1, "pwm", [15], {"f": 5})]})
    assert "kind" in errors({"channels": [ch(1, "dht20", [8, 9], kind="light")]})


def test_ledc_limit():
    chans = [ch(i, "pwm", [p]) for i, p in enumerate([1, 2, 4, 5, 6, 7, 8, 9, 10], start=1)]
    assert "ledc" in errors({"channels": chans})


def test_blob_roundtrip():
    out = validate(D, {"channels": [ch(1, "digital_out", [16])]}, [])
    blob = build_blob(3, NodeSettings(rep_s=1), out)
    cfg = unpack_body(blob)
    assert cfg["cv"] == 3 and cfg["ch"][0] == {"i": 1, "t": 1, "p": [16], "o": {"al": 0, "def": 0, "mx": 0, "oo": 0}}


def test_slugify_vietnamese():
    assert slugify("Phòng khách") == "phong_khach"
    assert slugify("Đèn trần #2") == "den_tran_2"


def test_blob_crc_fits_int32_for_fw_010():
    import zlib

    out = validate(D, {"channels": [ch(1, "digital_out", [16])]}, [])
    for v in range(1, 300):  # many versions -> roughly half would exceed 2^31 without padding
        blob = build_blob(v, NodeSettings(rep_s=1), out)
        assert zlib.crc32(blob) < 0x80000000
        assert unpack_body(blob)["cv"] == v
