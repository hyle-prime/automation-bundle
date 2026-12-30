#!/usr/bin/env python3
"""Public entrypoint: V18 nationwide two-word-name split-address generation with historical queue read support.

thai_legacy.py is an immutable compatibility implementation. Data generation,
models, validation and writing exported here use the V18 two-word-name split-address renderer.
Historical V11/V12 implementations remain byte-frozen and readable.
"""
from thai_generator_v18 import (
    GENERATOR_VERSION, V7_GENERATOR_VERSION, SUPPORTED_GENERATOR_VERSIONS,
    COUNTRY, LINES_PER_RECORD, TOTAL_RECORDS, POSTAL_CODE_PATTERN, matches_postal_code, DEFAULT_SURNAME_MIN_CODEPOINTS,
    DEFAULT_THREE_TOKEN_PERCENT, ADDRESS_PROFILES, NUMERIC_STYLES, LOCATION_POLICIES,
    OUTPUT_FILE, PROVENANCE_QUEUE_FILE, SCRIPT_DIRECTORY, GenerationError,
    Location, LocationCatalog, NameCorpus, Village, VillageCatalog, ValidationResult,
    GenerationConfig, GenerationContext, BatchMetadata, AddressMetadata, SyntheticRecord,
    NAME_EVIDENCE, PATTERN_CODES, sha256_file, sha256_text, seven_line_payload,
    address_block_sha256, load_location_catalog, load_locations, load_name_corpus,
    load_admin_reference, load_village_catalog, parse_house_number, count_thai_consonants,
    is_valid_thai_name_token, long_surname_pool, format_address1, format_address2,
    validate_rendered_record_lines, candidate_hard_rejection_reasons, validate_records,
    generate_records, build_provenance_lines, validate_queue_pair, save_queue,
    validate_native_language_review, export_native_language_review, statistics,
    print_statistics, build_argument_parser, main as _legacy_main, _default_generation_context,
    _default_location_catalog, _default_village_catalog,
)

TARGET_POSTAL_CODE = None

def main(argv=None):
    import sys
    from thai_address_store import DEFAULT_DATABASE
    args = list(sys.argv[1:] if argv is None else argv)
    # Explicit TXT outputs keep the legacy export interface. Ordinary generation
    # appends to SQLite, so existing allocations and receipts survive refills.
    explicit_output = any(arg.split("=", 1)[0] in
        ("--database", "--output", "--provenance-output") for arg in args)
    if not explicit_output:
        args.extend(("--database", str(DEFAULT_DATABASE)))
    return _legacy_main(args)


if __name__ == "__main__":
    raise SystemExit(main())
