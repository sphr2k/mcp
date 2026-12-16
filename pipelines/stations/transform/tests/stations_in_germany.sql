-- Coordinates must lie in or near Germany; a parsing slip (e.g. decimal comma) fails here.
select * from {{ ref('stations') }}
where lat not between 47.0 and 55.2 or lon not between 5.5 and 15.5
