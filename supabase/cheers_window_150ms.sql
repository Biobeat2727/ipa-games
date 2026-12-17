create or replace function public.cheers_window() returns interval
language sql immutable set search_path = '' as $$ select interval '150 milliseconds' $$;
select public.cheers_window() as tie_window,
       interval '149 milliseconds' <= public.cheers_window() as accepts_149,
       interval '150 milliseconds' <= public.cheers_window() as accepts_150,
       interval '151 milliseconds' > public.cheers_window() as excludes_151,
       public.cheers_settle() as settle_time;
