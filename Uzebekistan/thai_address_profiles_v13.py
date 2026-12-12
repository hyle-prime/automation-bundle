"""Long-form Thai presentation of the existing, validated V9 components.

No new random draws, invented Moo relation, room, or locality are introduced.
Historical component identity is independent of these longer labels.
"""
import thai_address_profiles_v9 as base

PRESENTATION_VERSION = "thai-address-presentation-v13-long-v1"
PROFILE_VERSION = base.PROFILE_VERSION
AddressComponents = base.AddressComponents
ROAD_NAMES = base.ROAD_NAMES
ROAD_SOURCE_FILE = base.ROAD_SOURCE_FILE
generate_components = base.generate_components
component_rejection_reasons = base.component_rejection_reasons
semantic_key = base.semantic_key


def _digits(text, numeric_style):
    if numeric_style not in ("thai", "ascii"):
        raise ValueError("numeric_style must be thai or ascii")
    source,target = ("0123456789", "๐๑๒๓๔๕๖๗๘๙") if numeric_style=="thai" else ("๐๑๒๓๔๕๖๗๘๙", "0123456789")
    return text.translate(str.maketrans(source,target))


def render_components(components, moo_number, village_name, *, numeric_style="thai",
                      detailed=False, address_profile="detailed", profile_version=PROFILE_VERSION):
    if type(detailed) is not bool:
        raise ValueError("detailed must be bool")
    if detailed:
        address_profile="detailed"
    if address_profile not in ("natural","compact","detailed"):
        raise ValueError("unsupported_address_profile")
    if address_profile!="detailed":
        return base.render_components(components,moo_number,village_name,numeric_style=numeric_style,
            address_profile=address_profile,profile_version=profile_version)
    base._require_valid(components,moo_number,profile_version=profile_version)
    village=base._village_text(village_name)
    if village and moo_number is None:
        raise ValueError("village_name_requires_moo")
    c=components
    parts=["บ้านเลขที่ "+c.house_number]
    if c.project_name:
        parts.append("โครงการหมู่บ้านจัดสรร"+c.project_name)
    if c.building_name:
        label="อาคารอพาร์ตเมนต์พักอาศัย" if c.site_model=="low_rise_apartment" else "อาคารชุดคอนโดมิเนียม"
        parts.append(label+c.building_name)
        if c.building_number is not None:
            parts.append("อาคารหมายเลข "+str(c.building_number))
        parts.append(f"ชั้นที่ {c.floor} จากทั้งหมด {c.total_floors} ชั้น")
        parts.append("ห้องเลขที่ "+c.room)
    if moo_number is not None:
        parts.append("หมู่ที่ "+str(moo_number))
    if village:
        parts.append(village)
    if c.soi_number is not None:
        parts.append("ซอยหมายเลข "+str(c.soi_number))
    if c.road_name:
        parts.append("ถนน"+c.road_name+(" หมายเลข "+str(c.road_number) if c.road_number else ""))
    return _digits(" ".join(parts),numeric_style)


def render_address2(location, address_profile="detailed", *, numeric_style="thai"):
    if address_profile not in ("natural","compact","detailed"):
        raise ValueError("unsupported_address_profile")
    bangkok=location.province_code=="10"
    subdistrict=("แขวง" if bangkok else "ตำบล")+location.subdistrict_th
    if address_profile!="detailed":
        return _digits(subdistrict,numeric_style)
    district=("เขต" if bangkok else "อำเภอ")+location.district_th
    province=location.province_th if bangkok else "จังหวัด"+location.province_th
    return _digits(" ".join((subdistrict,district,province,"รหัสไปรษณีย์ "+location.postal_code,"ประเทศไทย")),numeric_style)
