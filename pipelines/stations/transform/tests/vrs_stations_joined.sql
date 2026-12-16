-- Nearly every VRS feed station must be found in the zHV; a broken join or a
-- changed id format shows up as a sudden drop.
with v as (select count(*) as n from {{ ref('stg_vrs_stations') }}),
     j as (select count(*) as n from {{ ref('stations') }} where vrs_number is not null)
select * from v, j where j.n < 0.95 * v.n or v.n < 5000
