"""Split site/street and unit/subdistrict fields without duplicating form fields."""
import thai_address_profiles_v9 as base

PRESENTATION_VERSION = "thai-address-presentation-v14-split-fields-v1"
PROFILE_VERSION = base.PROFILE_VERSION
AddressComponents = base.AddressComponents
ROAD_NAMES = base.ROAD_NAMES
ROAD_SOURCE_FILE = base.ROAD_SOURCE_FILE
generate_components = base.generate_components
component_rejection_reasons = base.component_rejection_reasons
semantic_key = base.semantic_key


def _digits(text, numeric_style):
    if numeric_style not in ("thai","ascii"):
        raise ValueError("numeric_style must be thai or ascii")
    source,target=("0123456789","๐๑๒๓๔๕๖๗๘๙") if numeric_style=="thai" else ("๐๑๒๓๔๕๖๗๘๙","0123456789")
    return text.translate(str.maketrans(source,target))


def _profile(address_profile):
    if address_profile not in ("natural","compact","detailed"):
        raise ValueError("unsupported_address_profile")


def render_components(components,moo_number,village_name,*,numeric_style="thai",detailed=False,
                      address_profile="detailed",profile_version=PROFILE_VERSION):
    if type(detailed) is not bool:
        raise ValueError("detailed must be bool")
    if detailed:
        address_profile="detailed"
    _profile(address_profile)
    base._require_valid(components,moo_number,profile_version=profile_version)
    village=base._village_text(village_name)
    if village and moo_number is None:
        raise ValueError("village_name_requires_moo")
    c=components
    prefix="บ้านเลขที่ " if address_profile=="detailed" else (
        "" if address_profile=="compact" or base.natural_opening(c)=="direct" else "เลขที่ ")
    parts=[prefix+c.house_number]
    if moo_number is not None:
        parts.append(("หมู่ " if address_profile=="compact" else "หมู่ที่ ")+str(moo_number))
    if village and address_profile!="compact":
        parts.append(village)
    if c.soi_number is not None:
        parts.append("ซอย "+str(c.soi_number))
    if c.road_name:
        parts.append("ถนน"+c.road_name+(" "+str(c.road_number) if c.road_number else ""))
    return _digits(" ".join(parts),numeric_style)


def render_address2(location,address_profile="detailed",*,components=None,numeric_style="thai"):
    _profile(address_profile)
    parts=[]
    if components is not None:
        c=components
        if c.subdistrict_code!=location.subdistrict_code:
            raise ValueError("site_scope_mismatch")
        base._require_valid(c,c.moo_number)
        if c.project_name:
            parts.append("โครงการ"+c.project_name)
        if c.building_name:
            label="อาคาร" if address_profile=="compact" else (
                "อพาร์ตเมนต์" if c.site_model=="low_rise_apartment" else "คอนโดมิเนียม")
            parts.append(label+c.building_name)
            if c.building_number is not None:
                parts.append("อาคาร "+str(c.building_number))
            parts.extend(("ชั้น "+str(c.floor),"ห้อง "+c.room))
    parts.append(("แขวง" if location.province_code=="10" else "ตำบล")+location.subdistrict_th)
    return _digits(" ".join(parts),numeric_style)
