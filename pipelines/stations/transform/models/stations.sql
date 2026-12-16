-- One row per DHID: the zHV station, with its VRS stop number where the VRS feed has it.
select
    z.dhid,
    z.name,
    z.lat,
    z.lon,
    z.municipality_code,
    z.municipality,
    z.authority,
    v.vrs_number,
    v.vrs_name
from {{ ref('stg_zhv_stations') }} z
left join {{ ref('stg_vrs_stations') }} v using (dhid)
