-- One row per DHID: the zHV station, and whether the VRS feed lists it.
select
    z.dhid,
    z.name,
    z.lat,
    z.lon,
    z.municipality_code,
    z.municipality,
    z.authority,
    v.dhid is not null as in_vrs_feed
from {{ ref('stg_zhv_stations') }} z
left join {{ ref('stg_vrs_stations') }} v using (dhid)
