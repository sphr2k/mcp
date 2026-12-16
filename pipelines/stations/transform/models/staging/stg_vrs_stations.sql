-- Stations of the VRS feed, keyed by DHID. Their DHID's last part is not
-- reliably the VRS-internal (ASS) stop number, so none is derived here.
select stop_id as dhid, name as vrs_name
from {{ source('raw', 'vrs_stops') }}
where location_type = '1' and len(string_split(stop_id, ':')) = 3
