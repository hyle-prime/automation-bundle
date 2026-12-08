# Student Verification Helper

Load this folder as an unpacked MV3 extension through the browser's extensions page. It is isolated from the existing login and payment helpers. The popup accepts exactly seven field lines and fills the visible official SheerID form after an explicit click. It never submits, switches records, retries a rejection, or reads Gmail. Operator's verified-profile driver owns end-to-end execution; this standalone helper is an optional manual fallback and has not been installed automatically.

Record order: school name, first name, last name, numeric birth month, day, year, email. The school and month must match official visible options exactly. Missing/ambiguous controls, unsupported UI, and rejected states stop the action. The helper keeps no student data in extension storage.
