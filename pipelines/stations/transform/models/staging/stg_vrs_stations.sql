-- Stations of the VRS feed. Their DHID's last part is the VRS stop number
-- the VRS timetable system (ASS) is queried with: de:05315:11111 -> 11111.
select stop_id as dhid, name as vrs_name, split_part(stop_id, ':', 3) as vrs_number
from {{ source('raw', 'vrs_stops') }}
where location_type = '1' and len(string_split(stop_id, ':')) = 3
