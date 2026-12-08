#!/usr/bin/env python3
"""Public entrypoint: nationwide V11 generation, with V12 queue read support.

thai_legacy.py is an immutable compatibility implementation. Data generation,
models, validation and writing exported here use the original nationwide V11.
The V12 reader remains available for queues produced during the postal-only run.
"""
from thai_generator_v11 import (
    GENERATOR_VERSION, V7_GENERATOR_VERSION, SUPPORTED_GENERATOR_VERSIONS,
    COUNTRY, LINES_PER_RECORD, TOTAL_RECORDS, DEFAULT_SURNAME_MIN_CODEPOINTS,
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
    print_statistics, build_argument_parser, main, _default_generation_context,
    _default_location_catalog, _default_village_catalog,
)

# Restore exact V11 generation instead of changing historical fingerprints.
# V12 dispatches its own queues and delegates V11/older queues to frozen readers.
from thai_generator_v12 import validate_queue_pair
from thai_generator_v12 import SUPPORTED_GENERATOR_VERSIONS as _READABLE_VERSIONS

SUPPORTED_GENERATOR_VERSIONS = (GENERATOR_VERSION, *(
    version for version in _READABLE_VERSIONS if version != GENERATOR_VERSION))
TARGET_POSTAL_CODE = None

if __name__ == "__main__":
    raise SystemExit(main())
