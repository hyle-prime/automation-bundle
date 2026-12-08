"""Synthetic Thai records with curated display labels and component addresses.

The historical implementation is kept byte-for-byte in thai_legacy.py. Only its
raw data loaders, name/location schedules and transactional filesystem helpers
are reused here. Version 8 has its own models, validation and provenance.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, replace
from decimal import Decimal
from functools import cached_property, lru_cache
from pathlib import Path
from types import MappingProxyType
from typing import Sequence

import thai_legacy as legacy
import thai_address_profiles as address
import thai_data_quality as quality

GENERATOR_VERSION = "thai-synthetic-v8"
V7_GENERATOR_VERSION = legacy.GENERATOR_VERSION
SUPPORTED_GENERATOR_VERSIONS = (GENERATOR_VERSION, *legacy.SUPPORTED_GENERATOR_VERSIONS)
COUNTRY = legacy.COUNTRY
LINES_PER_RECORD = 7
TOTAL_RECORDS = legacy.TOTAL_RECORDS
DEFAULT_SURNAME_MIN_CODEPOINTS = 1
DEFAULT_THREE_TOKEN_PERCENT = Decimal(0)
ADDRESS_PROFILES = ("natural", "compact", "detailed")
NUMERIC_STYLES = ("thai", "ascii")
LOCATION_POLICIES = legacy.LOCATION_POLICIES
OUTPUT_FILE = legacy.OUTPUT_FILE
PROVENANCE_QUEUE_FILE = legacy.PROVENANCE_QUEUE_FILE
SCRIPT_DIRECTORY = legacy.SCRIPT_DIRECTORY
GenerationError = legacy.GenerationError
Location = legacy.Location
LocationCatalog = legacy.LocationCatalog
NameCorpus = legacy.NameCorpus
Village = legacy.Village
VillageCatalog = legacy.VillageCatalog
ValidationResult = legacy.ValidationResult
sha256_file = legacy.sha256_file
sha256_text = legacy.sha256_text
seven_line_payload = legacy.seven_line_payload
address_block_sha256 = legacy.address_block_sha256
load_location_catalog = legacy.load_location_catalog
load_locations = legacy.load_locations
load_admin_reference = legacy.load_admin_reference
parse_house_number = legacy.parse_house_number
count_thai_consonants = legacy.count_thai_consonants
is_valid_thai_name_token = legacy.is_valid_thai_name_token
PATTERN_CODES = {
    "house_road": "U2_SYNTHETIC_STREET",
    "house_moo": "R4_SYNTHETIC_MOO_HOUSE",
    "apartment": "U5_SYNTHETIC_APARTMENT",
    "housing_project": "U6_SYNTHETIC_HOUSING_PROJECT",
}
NAME_EVIDENCE = "pinned_source_tokens_synthetic_two_component_combination"

# V8.3 sidecars recorded the exact source bytes at publication. The address
# module still reconstructs that model, so use its original hashes on reads.
V83_SOURCE_HASHES = {
    "address_model_sha256": "71cc12116811223523c49ca20f20649eeb55030c752e12e8b3db1aebc20b235b",
    "generator_implementation_sha256": "32f9d71f2d6594f6bb737eb69a4f20c35b4c99c15cd996711d5406b68fb924c5",
}
SUPPORTED_ADDRESS_MODELS = (address.PROFILE_VERSION, address.LEGACY_PROFILE_VERSION)


def load_name_corpus(directory=legacy.NAME_CORPUS_DIRECTORY, *, generator_version=GENERATOR_VERSION):
    if generator_version not in SUPPORTED_GENERATOR_VERSIONS:
        raise GenerationError("Name corpus version không được hỗ trợ.")
    return legacy.load_name_corpus(directory,generator_version=(V7_GENERATOR_VERSION
        if generator_version==GENERATOR_VERSION else generator_version))


def long_surname_pool(corpus,minimum=DEFAULT_SURNAME_MIN_CODEPOINTS):
    """Compatibility name; v8 defaults to the complete eligible source pool."""
    return legacy.long_surname_pool(corpus,minimum)


@dataclass(frozen=True)
class GenerationConfig:
    three_token_percent: Decimal = DEFAULT_THREE_TOKEN_PERCENT
    location_policy: str = "coverage_first"
    address_profile: str = "natural"
    surname_min_codepoints: int = DEFAULT_SURNAME_MIN_CODEPOINTS
    generator_version: str = GENERATOR_VERSION
    numeric_style: str = "thai"
    address_model: str = address.PROFILE_VERSION

    def __post_init__(self):
        object.__setattr__(self, "three_token_percent", legacy.parse_three_token_percent(self.three_token_percent))
        if self.generator_version != GENERATOR_VERSION or self.three_token_percent != 0:
            raise GenerationError("V8 chỉ sinh tên hai phần; three_token_percent phải bằng 0.")
        if type(self.surname_min_codepoints) is not int or self.surname_min_codepoints < 1:
            raise GenerationError("surname_min_codepoints phải là integer dương, không phải bool.")
        if not isinstance(self.location_policy, str) or self.location_policy not in LOCATION_POLICIES:
            raise GenerationError("location_policy phải là coverage_first hoặc mueang_quota.")
        if not isinstance(self.address_profile, str) or self.address_profile not in ADDRESS_PROFILES:
            raise GenerationError("address_profile phải là natural, compact hoặc detailed.")
        if not isinstance(self.numeric_style, str) or self.numeric_style not in NUMERIC_STYLES:
            raise GenerationError("numeric_style phải là thai hoặc ascii.")
        if self.address_model not in SUPPORTED_ADDRESS_MODELS:
            raise GenerationError("Address model không được hỗ trợ.")

    def to_dict(self):
        return {"generator_version": self.generator_version, "requested_three_token_percent": "0",
                "location_policy": self.location_policy, "address_profile": self.address_profile,
                "surname_min_codepoints": self.surname_min_codepoints,
                "surname_profile": quality.surname_profile(self.surname_min_codepoints),
                "surname_length_metric": legacy.SURNAME_LENGTH_METRIC, "numeric_style": self.numeric_style,
                "address_model": self.address_model, "display_policy": quality.DISPLAY_POLICY_VERSION}


def load_village_catalog(*args, **kwargs):
    """A distinct curated view; never mutates the frozen legacy catalog."""
    raw = legacy.load_village_catalog(*args, **kwargs)
    relations = {}
    by_code = defaultdict(list)
    for key, village in raw.relations.items():
        decision = quality.curate_village_label(village.subdistrict_code, village.moo_number, village.raw_source_label)
        # A local canonical override is reviewed separately from its raw variant.
        if village.canonical_name is not None:
            decision = quality.curate_village_label(village.subdistrict_code, village.moo_number, village.canonical_name)
        updated = replace(village, display_name=decision.display_name,
                          canonical_name=village.canonical_name if decision.display_name is not None else None,
                          name_kind=(village.name_kind if not decision.reasons else decision.name_kind))
        relations[key] = updated
        by_code[village.subdistrict_code].append(updated)
    return replace(raw, relations=MappingProxyType(relations),
        villages_by_subdistrict=MappingProxyType({code:tuple(sorted(values,key=lambda v:v.moo_number)) for code,values in by_code.items()}))


@lru_cache(maxsize=1)
def _default_location_catalog():
    return load_location_catalog()


@lru_cache(maxsize=1)
def _default_village_catalog():
    return load_village_catalog(locations=_default_location_catalog().locations)


@dataclass(frozen=True)
class GenerationContext:
    location_catalog: LocationCatalog
    name_corpus: NameCorpus
    village_catalog: VillageCatalog
    config: GenerationConfig = GenerationConfig()
    generator_version: str = GENERATOR_VERSION
    location_codes: tuple[str, ...] | None = None

    def __post_init__(self):
        if not isinstance(self.config, GenerationConfig) or self.generator_version != GENERATOR_VERSION:
            raise GenerationError("V8 context cần config/version v8.")
        if self.location_codes is not None and (not isinstance(self.location_codes,tuple) or not self.location_codes
                or any(c not in self.location_catalog.locations_by_subdistrict for c in self.location_codes)
                or tuple(sorted(set(self.location_codes))) != self.location_codes):
            raise GenerationError("location_codes phải là tuple mã xã canonical, duy nhất và đã sort.")
        for key,village in self.village_catalog.relations.items():
            if key!=(village.subdistrict_code,village.moo_number) or village.subdistrict_code not in self.location_catalog.locations_by_subdistrict:
                raise GenerationError("Village catalog có quan hệ không canonical.")
            decision=quality.curate_village_label(village.subdistrict_code,village.moo_number,
                village.canonical_name or village.raw_source_label)
            if decision.display_name!=village.display_name:
                raise GenerationError("V8 context cần village view đã áp display curation.")

    @cached_property
    def generation_location_codes(self):
        return tuple(sorted(self.location_catalog.locations_by_subdistrict)) if self.location_codes is None else self.location_codes

    @cached_property
    def surname_pool(self):
        return long_surname_pool(self.name_corpus,self.config.surname_min_codepoints)

    @cached_property
    def source_paths(self):
        return (*self.location_catalog.source_paths,*self.name_corpus.source_paths,*self.village_catalog.source_paths,
            Path(legacy.__file__).resolve(),Path(__file__).resolve(),Path(address.__file__).resolve(),
            Path(quality.__file__).resolve(),SCRIPT_DIRECTORY/"gen_thai.py",SCRIPT_DIRECTORY/"thai_language_review.py")

    @cached_property
    def source_hashes(self):
        implementation_hashes = V83_SOURCE_HASHES if self.config.address_model == address.LEGACY_PROFILE_VERSION else {
            "address_model_sha256": sha256_file(Path(address.__file__)),
            "generator_implementation_sha256": sha256_file(Path(__file__)),
        }
        return {"catalog_sha256":self.location_catalog.source_sha256,
            "admin_reference_sha256":self.location_catalog.reference.source_sha256,
            "name_corpus_sha256":self.name_corpus.source_sha256,
            "name_curation_sha256":self.name_corpus.curation_sha256,
            "village_catalog_sha256":self.village_catalog.source_sha256,
            "village_display_policy_sha256":quality.policy_fingerprint(),
            **implementation_hashes,
            "village_display_view_sha256":sha256_text(json.dumps([asdict(v) for _,v in
                sorted(self.village_catalog.relations.items())],ensure_ascii=False,sort_keys=True)),
            "given_name_pool_sha256":sha256_text(json.dumps(self.name_corpus.first_names,ensure_ascii=False)),
            "surname_pool_sha256":sha256_text(json.dumps(self.surname_pool,ensure_ascii=False))}

    @cached_property
    def fingerprint(self):
        return sha256_text(json.dumps({"config":self.config.to_dict(),"sources":self.source_hashes,
            "location_scope":self.generation_location_codes},sort_keys=True))


@lru_cache(maxsize=1)
def _default_generation_context():
    return GenerationContext(_default_location_catalog(),load_name_corpus(),_default_village_catalog())


@dataclass(frozen=True)
class BatchMetadata:
    config: GenerationConfig
    original_count: int
    seed: int
    context_fingerprint: str

    def __post_init__(self):
        if (not isinstance(self.config,GenerationConfig) or type(self.original_count) is not int
            or self.original_count<=0 or type(self.seed) is not int or self.seed<0
            or not isinstance(self.context_fingerprint,str) or re.fullmatch(r"[0-9a-f]{64}",self.context_fingerprint) is None):
            raise GenerationError("Batch metadata v8 không hợp lệ.")

    @cached_property
    def fingerprint(self):
        return sha256_text(f"{self.seed}:{self.context_fingerprint}:{self.original_count}")

    def to_dict(self):
        return {**self.config.to_dict(),"original_batch_count":self.original_count,
                "initial_two_token_count":self.original_count,"initial_three_token_count":0,
                "name_quota_rule":"n2=original_batch_count; n3=0","deduplication_scope":"within_original_batch"}


@dataclass(frozen=True)
class AddressMetadata:
    components: address.AddressComponents
    village: Village | None = None

    @property
    def pattern(self):
        return self.components.pattern

    @property
    def house_number(self):
        return self.components.house_number

    @property
    def detail_level(self):
        return "synthetic_components_with_source_moo" if self.village else "synthetic_components_moo_unknown"

    @property
    def address_evidence(self):
        return "synthetic_components_and_"+self.village.relation_evidence if self.village else "synthetic_address_components"


def format_address2(location, address_profile="natural", *, address_model=address.PROFILE_VERSION):
    if address_profile not in ADDRESS_PROFILES:
        raise GenerationError("Address profile không được hỗ trợ.")
    if address_model not in SUPPORTED_ADDRESS_MODELS:
        raise GenerationError("Address model không được hỗ trợ.")
    if address_model == address.LEGACY_PROFILE_VERSION:
        return legacy.format_address2(location, "detailed" if address_profile == "detailed" else "compact")
    bangkok = location.province_code == "10"
    subdistrict = ("แขวง" if bangkok else "ตำบล") + location.subdistrict_th
    if address_profile != "detailed":
        return subdistrict
    if bangkok:
        return f"{subdistrict} เขต{location.district_th} {location.province_th}"
    return f"{subdistrict} อำเภอ{location.district_th} จังหวัด{location.province_th}"


def format_address1(metadata, location, *, address_profile="natural", numeric_style="thai",
                    address_model=address.PROFILE_VERSION):
    if address_profile not in ADDRESS_PROFILES or numeric_style not in NUMERIC_STYLES:
        raise GenerationError("Address/numeric profile không được hỗ trợ.")
    village=metadata.village
    try:
        text=address.render_components(metadata.components,None if village is None else village.moo_number,
            None if village is None else village.display_name,numeric_style=numeric_style,
            detailed=address_profile=="detailed",profile_version=address_model)
    except (ValueError,TypeError,AttributeError) as error:
        raise GenerationError(f"Không render được address components: {error}") from error
    if address_profile != "detailed":
        return text
    return f"{text}, {format_address2(location, address_profile, address_model=address_model)}"


@dataclass(frozen=True)
class SyntheticRecord:
    given_name: str
    family_name: str
    location: Location
    address1: str
    address_metadata: AddressMetadata
    validation: ValidationResult
    batch: BatchMetadata
    additional_name: str = ""

    @property
    def name(self):
        return f"{self.given_name} {self.family_name}"

    @property
    def pattern(self):
        return self.address_metadata.pattern

    @property
    def address_profile(self):
        return self.batch.config.address_profile

    @property
    def address_key(self):
        return address.semantic_key(self.address_metadata.components,self.location.subdistrict_code,
            None if self.address_metadata.village is None else self.address_metadata.village.moo_number,
            profile_version=self.batch.config.address_model)

    def to_lines(self):
        return [COUNTRY,self.name,self.location.province_th,self.location.city_th,self.address1,
                format_address2(self.location,self.address_profile,address_model=self.batch.config.address_model),
                self.location.postal_code]


def validate_rendered_record_lines(lines, *, numeric_style="thai"):
    if numeric_style not in NUMERIC_STYLES:
        raise GenerationError("Numeric style không được hỗ trợ.")
    seven_line_payload(lines)
    if lines[0]!=COUNTRY or legacy.POSTAL_CODE_RE.fullmatch(lines[6]) is None:
        raise GenerationError("country/postal format không hợp lệ.")
    for index,value in enumerate(lines[1:6],1):
        legacy._validate_thai_field(value,f"Dòng {index+1}",source_digits=index in (4,5) and numeric_style=="ascii")
        if index in (4,5):
            forbidden=legacy.ASCII_DIGIT_RE if numeric_style=="thai" else legacy.THAI_DIGIT_RE
            if forbidden.search(value):
                raise GenerationError("Chữ số địa chỉ không khớp numeric_style.")


def candidate_hard_rejection_reasons(location, candidate, village_catalog, *, address_profile="natural",
                                     numeric_style="thai", address_model=address.PROFILE_VERSION):
    reasons=[]
    if not isinstance(candidate,AddressMetadata):
        return ("invalid_address_metadata",)
    village=candidate.village
    if village is not None:
        if not isinstance(village,Village) or not village_catalog.contains(village,location):
            reasons.append("invalid_village_relation")
        else:
            displayed=village.canonical_name or village.raw_source_label
            decision=quality.curate_village_label(village.subdistrict_code,village.moo_number,displayed)
            if decision.display_name!=village.display_name:
                reasons.append("uncurated_village_display")
    if village is None and village_catalog.for_location(location):
        reasons.append("available_moo_omitted")
    try:
        reasons.extend(address.component_rejection_reasons(candidate.components,location.subdistrict_code,
            None if village is None else village.moo_number,profile_version=address_model))
    except (TypeError,ValueError,AttributeError):
        reasons.append("invalid_address_components")
    try:
        rendered=format_address1(candidate,location,address_profile=address_profile,numeric_style=numeric_style,
            address_model=address_model)
        legacy._validate_thai_field(rendered,"Address1",source_digits=numeric_style=="ascii")
    except (GenerationError,TypeError,AttributeError):
        reasons.append("unrenderable_components")
    return tuple(reasons)


def _context_for(records, context=None):
    if context is not None:
        if not isinstance(context,GenerationContext):
            raise GenerationError("V8 cần GenerationContext v8.")
        return context
    if records and (not isinstance(records[0],SyntheticRecord) or not isinstance(records[0].batch,BatchMetadata)):
        raise GenerationError("V8 cần record/batch v8; writer không xuất lại queue legacy.")
    base=_default_generation_context()
    return replace(base,config=records[0].batch.config) if records else base


def validate_records(records, name_corpus=None, village_catalog=None, site_registry=None, location_catalog=None,
                     *, context=None, generator_version=GENERATOR_VERSION, surname_min_codepoints=None):
    if generator_version!=GENERATOR_VERSION:
        if generator_version not in legacy.SUPPORTED_GENERATOR_VERSIONS:
            raise GenerationError("Generator version không được hỗ trợ.")
        return legacy.validate_records(records,name_corpus,village_catalog,site_registry,location_catalog,
            generator_version=generator_version,surname_min_codepoints=14 if surname_min_codepoints is None else surname_min_codepoints)
    if any(not isinstance(r,SyntheticRecord) or not isinstance(r.batch,BatchMetadata) for r in records):
        raise GenerationError("Record không phải model v8.")
    ctx=_context_for(records,context)
    if ((name_corpus is not None and name_corpus!=ctx.name_corpus)
        or (location_catalog is not None and location_catalog!=ctx.location_catalog)
        or (village_catalog is not None and village_catalog!=ctx.village_catalog)):
        raise GenerationError("Catalog/pool validator phải khớp generation context.")
    corpus=name_corpus or ctx.name_corpus
    catalog=location_catalog or ctx.location_catalog
    villages=village_catalog or ctx.village_catalog
    minimum=ctx.config.surname_min_codepoints if surname_min_codepoints is None else surname_min_codepoints
    if minimum!=ctx.config.surname_min_codepoints:
        raise GenerationError("Ngưỡng họ của validator không khớp batch config.")
    pool=set(long_surname_pool(corpus,minimum))
    given=set(corpus.first_names)
    scope=set(ctx.generation_location_codes)
    original_batch=records[0].batch if records else None
    names=set(); keys=set(); rendered=set()
    for index,r in enumerate(records,1):
        if (r.batch!=original_batch or r.batch.context_fingerprint!=ctx.fingerprint
            or r.batch.config!=ctx.config or r.additional_name!="" or r.given_name not in given
            or r.family_name not in pool or r.given_name==r.family_name or r.name in names):
            raise GenerationError(f"Record {index}: tên hoặc config không hợp lệ/trùng.")
        if r.location.subdistrict_code not in scope or legacy.location_rejection_reasons(r.location,catalog):
            raise GenerationError(f"Record {index}: sai location/postal catalog.")
        reasons=candidate_hard_rejection_reasons(r.location,r.address_metadata,villages,
            address_profile=ctx.config.address_profile,numeric_style=ctx.config.numeric_style,
            address_model=ctx.config.address_model)
        if reasons:
            raise GenerationError(f"Record {index}: {','.join(reasons)}")
        if format_address1(r.address_metadata,r.location,address_profile=ctx.config.address_profile,
            numeric_style=ctx.config.numeric_style,address_model=ctx.config.address_model)!=r.address1:
            raise GenerationError(f"Record {index}: address render không khớp metadata.")
        expected_validation=ValidationResult(NAME_EVIDENCE,legacy.ADMIN_EVIDENCE,legacy.POSTAL_EVIDENCE,
                                             r.address_metadata.address_evidence,True)
        if r.validation!=expected_validation or r.validation.schema_valid is not True:
            raise GenerationError(f"Record {index}: sai evidence metadata.")
        visible=(r.location.subdistrict_code,r.address1.translate(legacy.THAI_TO_ASCII_DIGITS))
        if r.address_key in keys or visible in rendered:
            raise GenerationError(f"Record {index}: trùng identity/địa chỉ hiển thị.")
        names.add(r.name); keys.add(r.address_key); rendered.add(visible)
        validate_rendered_record_lines(r.to_lines(),numeric_style=ctx.config.numeric_style)


def _validate_complete_batch(records,seed,context):
    expected=BatchMetadata(context.config,len(records),seed,context.fingerprint)
    if any(r.batch!=expected for r in records):
        raise GenerationError("Batch count/seed/source/config không khớp; không lưu suffix như lô mới.")
    legacy.validate_name_diversity([(r.given_name,"",r.family_name) for r in records],context.name_corpus,
        surname_min_codepoints=context.config.surname_min_codepoints)
    legacy.validate_village_diversity(records,context.village_catalog)
    codes=[r.location.subdistrict_code for r in records]
    pool=context.generation_location_codes
    if any(c not in pool for c in codes):
        raise GenerationError("Location ngoài context scope.")
    if context.config.location_policy=="coverage_first":
        for start in range(0,len(codes),len(pool)):
            part=codes[start:start+len(pool)]
            if len(set(part))!=len(part):
                raise GenerationError("Location cycle lặp trước hết pool.")
        for field in ("province_code","district_code"):
            available={getattr(context.location_catalog.locations_by_subdistrict[c],field) for c in pool}
            prefix=records[:min(len(available),len(records))]
            if len({getattr(r.location,field) for r in prefix})!=len(prefix):
                raise GenerationError("Location prefix thiếu độ phủ.")
    elif sum(r.location.is_mueang_city for r in records)!=round(len(records)*legacy.MUEANG_CITY_TARGET_SHARE):
        raise GenerationError("Không đạt Mueang quota đã chọn.")


def generate_records(locations=None, *, total=TOTAL_RECORDS, seed=None, name_corpus=None, village_catalog=None,
                     location_catalog=None, three_token_percent=0, location_policy="coverage_first",
                     address_profile="natural", surname_min_codepoints=1, numeric_style="thai"):
    if type(total) is not int or total<=0:
        raise GenerationError("total phải là integer dương, không phải bool.")
    seed=legacy._effective_seed(seed)
    config=GenerationConfig(three_token_percent,location_policy,address_profile,surname_min_codepoints,
                            numeric_style=numeric_style)
    lc=location_catalog or _default_location_catalog()
    locations=tuple(lc.locations if locations is None else locations)
    if not locations or any(legacy.location_rejection_reasons(loc,lc) for loc in locations):
        raise GenerationError("Location đầu vào rỗng hoặc không canonical.")
    corpus=name_corpus or load_name_corpus()
    villages=village_catalog or _default_village_catalog()
    scope=tuple(sorted(loc.subdistrict_code for loc in locations))
    context=GenerationContext(lc,corpus,villages,config,
        location_codes=None if scope==tuple(sorted(lc.locations_by_subdistrict)) else scope)
    batch=BatchMetadata(config,total,seed,context.fingerprint)
    location_schedule=legacy.build_location_schedule(locations,total,random.Random(legacy.derived_seed(seed,"v8:locations")),location_policy)
    name_schedule=legacy.build_name_schedule(total,random.Random(legacy.derived_seed(seed,"v8:names")),corpus,
        surname_min_codepoints=surname_min_codepoints)
    rng=random.Random(legacy.derived_seed(seed,"v8:addresses"))
    village_schedule=legacy.VillageCycleSchedule(villages,seed)
    records=[]; keys=set(); visible_keys=set()
    for loc,(first,_,family) in zip(location_schedule,name_schedule):
        village=village_schedule.peek(loc) if villages.for_location(loc) else None
        for _ in range(legacy.MAX_ADDRESS_ATTEMPTS):
            comp=address.generate_components(loc.subdistrict_code,None if village is None else village.moo_number,rng)
            metadata=AddressMetadata(comp,village)
            text=format_address1(metadata,loc,address_profile=address_profile,numeric_style=numeric_style)
            rec=SyntheticRecord(first,family,loc,text,metadata,ValidationResult(NAME_EVIDENCE,
                legacy.ADMIN_EVIDENCE,legacy.POSTAL_EVIDENCE,metadata.address_evidence,True),batch)
            visible=(loc.subdistrict_code,text.translate(legacy.THAI_TO_ASCII_DIGITS))
            if rec.address_key in keys or visible in visible_keys:
                continue
            records.append(rec); keys.add(rec.address_key); visible_keys.add(visible)
            if village is not None:
                village_schedule.commit(loc,village)
            break
        else:
            raise GenerationError(f"Không tạo được địa chỉ duy nhất cho {loc.subdistrict_code}.")
    validate_records(records,context=context)
    _validate_complete_batch(records,seed,context)
    return records,seed


def _provenance_entry(record,sequence,context):
    village=record.address_metadata.village
    comp=record.address_metadata.components
    decision=None if village is None else quality.curate_village_label(village.subdistrict_code,village.moo_number,
        village.canonical_name or village.raw_source_label)
    return {"schema_version":2,"data_kind":"synthetic_consistent","generator_version":GENERATOR_VERSION,
        "sequence":sequence,"record_id":f"syn-{record.batch.fingerprint[:16]}-{sequence:05d}",
        "seed":str(record.batch.seed),"pattern":PATTERN_CODES[record.pattern],
        "location_code":record.location.subdistrict_code,"block_sha256":address_block_sha256(record.to_lines()),
        **context.source_hashes,"context_fingerprint":context.fingerprint,"batch_fingerprint":record.batch.fingerprint,
        "batch":record.batch.to_dict(),
        "name":{"given_name":record.given_name,"additional_name":"","family_name":record.family_name,
            "profile":quality.surname_profile(context.config.surname_min_codepoints),"evidence":NAME_EVIDENCE,
            "combination_is_synthetic":True,"language_reviewed":False,"legal_name_verified":False},
        "location":{**asdict(record.location),"administrative_evidence":legacy.ADMIN_EVIDENCE,
            "postal_evidence":legacy.POSTAL_EVIDENCE,"postal_delivery_verified":False},
        "address":{"components":asdict(comp),"village_moo_number":None if village is None else village.moo_number,
            "village_name_th":None if village is None else village.display_name,
            "village_raw_source_label":None if village is None else village.raw_source_label,
            "village_name_kind":None if village is None else village.name_kind,
            "village_source_id":None if village is None else village.source_id,
            "village_source_kind":None if village is None else village.source_kind,
            "display_decision":None if decision is None else asdict(decision),
            "address_evidence":record.address_metadata.address_evidence,
            "detail_level":record.address_metadata.detail_level,"house_number_is_synthetic":True,
            "road_and_premise_names_are_synthetic":True,"delivery_verified":False}}


def _checked_sources(context,**hashes):
    for key,value in hashes.items():
        if value is not None and context.source_hashes.get(key)!=value:
            raise GenerationError(f"Source hash không khớp context: {key}.")


def build_provenance_lines(records, *, seed, context=None, catalog_sha256=None,name_corpus_sha256=None,
                           admin_reference_sha256=None,village_catalog_sha256=None):
    ctx=_context_for(records,context)
    _checked_sources(ctx,catalog_sha256=catalog_sha256,name_corpus_sha256=name_corpus_sha256,
        admin_reference_sha256=admin_reference_sha256,village_catalog_sha256=village_catalog_sha256)
    validate_records(records,context=ctx)
    _validate_complete_batch(records,legacy._effective_seed(seed),ctx)
    return "".join(json.dumps(_provenance_entry(r,i,ctx),ensure_ascii=False,sort_keys=True)+"\n" for i,r in enumerate(records,1))


def _config_from_payload(payload):
    info=payload["batch"]
    return GenerationConfig(info["requested_three_token_percent"],info["location_policy"],info["address_profile"],
        info["surname_min_codepoints"],info["generator_version"],info["numeric_style"],info["address_model"])


def validate_queue_pair(output_path,provenance_path, *, expected_total=None,context=None,semantic=True):
    """Dispatch known historical versions explicitly; never guess an unknown version."""
    try:
        lines=Path(output_path).read_text(encoding="utf-8").splitlines()
        raw=Path(provenance_path).read_text(encoding="utf-8").splitlines()
        payloads=[json.loads(line) for line in raw]
    except (OSError,UnicodeError,ValueError) as error:
        raise GenerationError(f"Không đọc được queue/provenance: {error}") from error
    if len(lines)%7 or len(payloads)!=len(lines)//7 or expected_total is not None and len(payloads)!=expected_total:
        raise GenerationError("Số dòng queue/provenance không khớp contract.")
    if any(not isinstance(p,dict) for p in payloads):
        raise GenerationError("Provenance phải là JSON objects.")
    if expected_total is not None and (type(expected_total) is not int or expected_total<0):
        raise GenerationError("expected_total phải là integer không âm.")
    if type(semantic) is not bool:
        raise GenerationError("semantic phải là bool.")
    if any(not isinstance(p.get("generator_version"),str) for p in payloads):
        raise GenerationError("Queue thiếu generator_version hợp lệ.")
    versions={p.get("generator_version") for p in payloads}
    if not payloads:
        return
    if len(versions)!=1 or next(iter(versions)) not in SUPPORTED_GENERATOR_VERSIONS:
        raise GenerationError("Queue thiếu version, version lạ hoặc trộn phiên bản.")
    version=next(iter(versions))
    if version!=GENERATOR_VERSION:
        if context is not None and (not isinstance(context,legacy.GenerationContext) or context.generator_version!=version):
            raise GenerationError("Legacy queue cần đúng context phiên bản cũ.")
        return legacy.validate_queue_pair(Path(output_path),Path(provenance_path),expected_total=expected_total,
            context=context,semantic=semantic)
    try:
        cfg=_config_from_payload(payloads[0])
        ctx=(context or replace(_default_generation_context(),config=cfg)) if semantic else None
        if semantic and (not isinstance(ctx,GenerationContext) or ctx.config!=cfg):
            raise GenerationError("V8 context/config không khớp queue.")
        first=payloads[0]
        batch=BatchMetadata(cfg,first["batch"]["original_batch_count"],int(first["seed"]),
                            ctx.fingerprint if semantic else first["context_fingerprint"])
        previous=0; records=[]
        for p,index in zip(payloads,range(len(payloads))):
            seq=p["sequence"]; block=lines[index*7:(index+1)*7]
            if (type(p.get("schema_version")) is not int or p["schema_version"]!=2
                or p.get("data_kind")!="synthetic_consistent" or type(seq) is not int or seq<=0
                or seq>batch.original_count or previous and seq!=previous+1
                or not isinstance(p["seed"],str) or re.fullmatch(r"[0-9]+",p["seed"]) is None
                or p["seed"]!=str(batch.seed) or p.get("block_sha256")!=address_block_sha256(block)
                or json.dumps(p["batch"],sort_keys=True)!=json.dumps(first["batch"],sort_keys=True)
                or p.get("context_fingerprint")!=batch.context_fingerprint
                or p.get("batch_fingerprint")!=batch.fingerprint
                or p.get("record_id")!=f"syn-{batch.fingerprint[:16]}-{seq:05d}"
                or re.fullmatch(r"syn-[0-9a-f]{16}-[0-9]{5,}",str(p.get("record_id",""))) is None
                or re.fullmatch(r"[UR][0-9]_[A-Z0-9_]+",str(p.get("pattern",""))) is None
                or re.fullmatch(r"[0-9]{6}",str(p.get("location_code",""))) is None
                or re.fullmatch(r"[0-9a-f]{64}",str(p.get("catalog_sha256",""))) is None):
                raise GenerationError("V8 provenance sai schema/hash/sequence/seed.")
            previous=seq
            if not semantic:
                continue
            loc=ctx.location_catalog.locations_by_subdistrict[p["location_code"]]
            moo=p["address"]["village_moo_number"]
            if moo is not None and (type(moo) is not int or not 1<=moo<=99):
                raise GenerationError("Moo metadata sai kiểu/phạm vi.")
            village=None if moo is None else ctx.village_catalog.relations[(loc.subdistrict_code,moo)]
            comp=address.AddressComponents(**p["address"]["components"])
            meta=AddressMetadata(comp,village)
            record=SyntheticRecord(p["name"]["given_name"],p["name"]["family_name"],loc,block[4],meta,
                ValidationResult(NAME_EVIDENCE,legacy.ADMIN_EVIDENCE,legacy.POSTAL_EVIDENCE,meta.address_evidence,True),batch)
            if record.to_lines()!=block or json.dumps(_provenance_entry(record,seq,ctx),sort_keys=True)!=json.dumps(p,sort_keys=True):
                raise GenerationError("V8 provenance mâu thuẫn record/source/config.")
            records.append(record)
        if previous!=batch.original_count:
            raise GenerationError("Queue phải là lô đầy đủ hoặc suffix liên tiếp đến cuối lô.")
        if semantic:
            validate_records(records,context=ctx)
            if payloads[0]["sequence"]==1:
                _validate_complete_batch(records,batch.seed,ctx)
    except (KeyError,TypeError,ValueError,AttributeError) as error:
        if isinstance(error,GenerationError):
            raise
        raise GenerationError(f"V8 provenance/context không hợp lệ: {error}") from error


def validate_native_language_review(records,seed,context,review_path,expected_sha256, *, require_complete=True):
    import thai_language_review as review
    validate_records(records,context=context)
    _validate_complete_batch(records,seed,context)
    try:
        return review.evaluate_native_review(records,seed,context,review_path,expected_sha256,require_complete=require_complete)
    except review.NativeReviewError as error:
        raise GenerationError(str(error)) from error


def export_native_language_review(records,seed,context,destination, *, additional_protected_paths=()):
    import thai_language_review as review
    validate_records(records,context=context)
    _validate_complete_batch(records,seed,context)
    try:
        return review.export_review_packet(records,seed,context,Path(destination),protected_paths=(
            OUTPUT_FILE,PROVENANCE_QUEUE_FILE,*context.source_paths,*additional_protected_paths))
    except review.NativeReviewError as error:
        raise GenerationError(str(error)) from error


def save_queue(records,output_path,provenance_path, *, seed,context=None,catalog_sha256=None,
               name_corpus_sha256=None,admin_reference_sha256=None,village_catalog_sha256=None,
               protected_source_paths=(),require_native_review=False,native_review_path=None,native_review_sha256=None):
    ctx=_context_for(records,context)
    output_path=Path(output_path); provenance_path=Path(provenance_path)
    legacy._validate_publish_paths(output_path,provenance_path,(*ctx.source_paths,*protected_source_paths))
    legacy._validate_native_review_arguments(require_native_review,native_review_path,native_review_sha256)
    payload=build_provenance_lines(records,seed=seed,context=ctx,catalog_sha256=catalog_sha256,
        name_corpus_sha256=name_corpus_sha256,admin_reference_sha256=admin_reference_sha256,village_catalog_sha256=village_catalog_sha256)
    if native_review_path is not None:
        reviewed=validate_native_language_review(records,seed,ctx,native_review_path,native_review_sha256)
        legacy._validate_publish_paths(output_path,provenance_path,reviewed.protected_paths)
    queue="".join(seven_line_payload(r.to_lines())+"\n" for r in records)
    staged=[]
    try:
        staged.append(legacy._stage_text(output_path,queue))
        staged.append(legacy._stage_text(provenance_path,payload))
        validate_queue_pair(*staged,expected_total=len(records),context=ctx)
        legacy._publish_staged_pair(staged[0],output_path,staged[1],provenance_path,
            verify_published=lambda:validate_queue_pair(output_path,provenance_path,expected_total=len(records),context=ctx))
    except Exception as error:
        for path in staged:
            legacy._cleanup_temporary(path,error)
        raise


def statistics(records,context):
    families=Counter(r.family_name for r in records)
    labels=[r.address_metadata.village for r in records if r.address_metadata.village]
    lengths=[len(r.address1) for r in records]
    return {"generator_version":GENERATOR_VERSION,"records":len(records),"configuration":context.config.to_dict(),
        "available_surnames":len(context.name_corpus.surnames),"eligible_surnames":len(context.surname_pool),
        "unique_surnames":len(families),"surname_repeat_min":min(families.values(),default=0),
        "surname_repeat_max":max(families.values(),default=0),"unique_full_names":len({r.name for r in records}),
        "unique_semantic_addresses":len({r.address_key for r in records}),"patterns":dict(Counter(r.pattern for r in records)),
        "building_with_moo":sum(r.pattern=="apartment" and r.address_metadata.village is not None for r in records),
        "road_records":sum(r.address_metadata.components.road_name is not None for r in records),
        "soi_records":sum(r.address_metadata.components.soi_number is not None for r in records),
        "hidden_bad_source_labels":sum(v.name_kind=="suppressed_source_label" for v in context.village_catalog.relations.values()),
        "number_only_labels":sum(v.name_kind=="number_only_label" for v in context.village_catalog.relations.values()),
        "label_review_flags":dict(Counter(flag for v in context.village_catalog.relations.values()
            for flag in quality.curate_village_label(v.subdistrict_code,v.moo_number,v.canonical_name or v.raw_source_label).review_flags)),
        "displayed_bad_labels":sum(bool(quality.display_label_rejection_reasons(v.display_name)) for v in labels if v.display_name),
        "province_codes":len({r.location.province_code for r in records}),
        "district_codes":len({r.location.district_code for r in records}),
        "subdistrict_codes":len({r.location.subdistrict_code for r in records}),
        "address1_length":{"min":min(lengths,default=0),"mean":sum(lengths)/max(1,len(lengths)),"max":max(lengths,default=0)},
        "distribution_scope":"synthetic_test_policy_not_population_or_urban_share",
        "language_reviewed":False,"postal_delivery_verified":False}


def print_statistics(records,seed,name_corpus=None,village_catalog=None,context=None):
    print("seed="+str(seed))
    print(json.dumps(statistics(records,_context_for(records,context)),ensure_ascii=False,sort_keys=True))


def build_argument_parser():
    p=argparse.ArgumentParser(description="Sinh dữ liệu Thái Lan synthetic v8 theo hợp đồng 7 dòng.")
    p.add_argument("--count",type=legacy._positive_int,default=TOTAL_RECORDS)
    p.add_argument("--seed",type=legacy._nonnegative_int)
    p.add_argument("--three-token-percent",default="0",help="Chỉ chấp nhận 0: tên riêng + họ nguyên vẹn.")
    p.add_argument("--surname-min-codepoints",type=legacy._positive_int,default=1,help="Mặc định toàn pool; dùng 14 cho họ dài.")
    p.add_argument("--address-profile",choices=ADDRESS_PROFILES,default="natural")
    p.add_argument("--numeric-style",choices=NUMERIC_STYLES,default="thai")
    p.add_argument("--location-policy",choices=LOCATION_POLICIES,default="coverage_first")
    for option,default in (("geography",legacy.GEOGRAPHY_FILE),("geography-manifest",legacy.GEOGRAPHY_MANIFEST_FILE),
        ("admin-reference",legacy.ADMIN_REFERENCE_FILE),("admin-reference-manifest",legacy.ADMIN_REFERENCE_MANIFEST_FILE),
        ("village-catalog",legacy.VILLAGE_CATALOG_FILE),("village-catalog-manifest",legacy.VILLAGE_CATALOG_MANIFEST_FILE),
        ("village-local-overrides",legacy.VILLAGE_LOCAL_OVERRIDE_FILE),
        ("village-local-overrides-manifest",legacy.VILLAGE_LOCAL_OVERRIDE_MANIFEST_FILE),
        ("output",OUTPUT_FILE),("provenance-output",PROVENANCE_QUEUE_FILE)):
        p.add_argument("--"+option,type=Path,default=default)
    p.add_argument("--check-only",action="store_true")
    p.add_argument("--export-native-review",type=Path)
    p.add_argument("--require-native-review",action="store_true")
    p.add_argument("--native-review",type=Path)
    p.add_argument("--native-review-sha256")
    return p


def main(argv=None):
    args=build_argument_parser().parse_args(argv)
    try:
        config=GenerationConfig(args.three_token_percent,args.location_policy,args.address_profile,
            args.surname_min_codepoints,numeric_style=args.numeric_style)
        if args.export_native_review is not None and (args.native_review is not None or args.native_review_sha256 is not None):
            raise GenerationError("Xuất và nhập quyết định duyệt là hai bước riêng.")
        legacy._validate_native_review_arguments(args.require_native_review and args.export_native_review is None,
            args.native_review,args.native_review_sha256)
        lc=load_location_catalog(args.geography,args.admin_reference,args.admin_reference_manifest,args.geography_manifest)
        corpus=load_name_corpus()
        villages=load_village_catalog(args.village_catalog,args.village_catalog_manifest,lc.locations,
            args.village_local_overrides,args.village_local_overrides_manifest)
        records,seed=generate_records(lc.locations,total=args.count,seed=args.seed,name_corpus=corpus,
            village_catalog=villages,location_catalog=lc,three_token_percent=config.three_token_percent,
            location_policy=config.location_policy,address_profile=config.address_profile,
            surname_min_codepoints=config.surname_min_codepoints,numeric_style=config.numeric_style)
        context=GenerationContext(lc,corpus,villages,config)
        if args.export_native_review is not None:
            result=export_native_language_review(records,seed,context,args.export_native_review,
                additional_protected_paths=(args.output,args.provenance_output))
            print("native_language_review="+json.dumps(result,ensure_ascii=False,sort_keys=True))
        elif args.native_review is not None:
            result=validate_native_language_review(records,seed,context,args.native_review,args.native_review_sha256)
            print("native_language_review="+json.dumps(result.report,ensure_ascii=False,sort_keys=True))
        if not args.check_only and args.export_native_review is None:
            save_queue(records,args.output,args.provenance_output,seed=seed,context=context,
                require_native_review=args.require_native_review,native_review_path=args.native_review,
                native_review_sha256=args.native_review_sha256)
            print(f"Đã ghi queue: {args.output}")
            print(f"Đã ghi provenance: {args.provenance_output}")
        print_statistics(records,seed,context=context)
        return 0
    except (GenerationError,OSError) as error:
        import sys
        print(f"Lỗi: {error}",file=sys.stderr)
        return 1
