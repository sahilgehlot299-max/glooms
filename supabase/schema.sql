create extension if not exists pgcrypto;

create table if not exists public.products (
    id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name text not null unique,
    description text not null default '',
    mini_price integer not null check (mini_price >= 0),
    price integer not null check (price >= 0),
    mini_original_price integer check (mini_original_price is null or mini_original_price >= mini_price),
    original_price integer check (original_price is null or original_price >= price),
    images jsonb not null default '[]'::jsonb check (jsonb_typeof(images) = 'array'),
    fragrance_notes jsonb not null default '[]'::jsonb check (jsonb_typeof(fragrance_notes) = 'array'),
    category text not null default '',
    stock_quantity integer check (stock_quantity is null or stock_quantity >= 0),
    is_available boolean not null default true,
    is_featured boolean not null default false,
    rating numeric(2,1) not null default 0 check (rating between 0 and 5),
    review_count integer not null default 0 check (review_count >= 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

alter table public.products add column if not exists mini_original_price integer;
alter table public.products drop constraint if exists products_mini_original_price_check;
alter table public.products add constraint products_mini_original_price_check
    check (mini_original_price is null or mini_original_price >= mini_price);

alter table public.products enable row level security;
drop policy if exists "Anyone can view available products" on public.products;
create policy "Anyone can view available products"
    on public.products for select
    to anon, authenticated
    using (is_available);
revoke all on public.products from anon, authenticated;
grant select on public.products to anon, authenticated;

insert into public.products
    (id, name, description, mini_price, price, mini_original_price, original_price, images, category)
values
    ('polo', 'AZUREON', 'Deep Blue Aura', 199, 199, 279, 279, '["./1000082980-removebg-preview.png"]', ''),
    ('oud', 'NOIR OUD', 'Rich Gold Aura', 199, 199, 279, 279, '["./1000082979-removebg-preview.png"]', ''),
    ('rose', 'ROSÉ', 'Crimson Aura', 199, 199, 279, 279, '["./1000082978-removebg-preview.png"]', ''),
    ('shanaya', 'VESPER', 'Mystic Purple', 199, 199, 279, 279, '["./1000082973-removebg-preview.png"]', ''),
    ('mix-fruit', 'IGNIS', 'Vibrant Orange', 199, 199, 279, 279, '["./1000082977-removebg-preview.png"]', ''),
    ('azaro', 'MALACHITE', 'Silver Aura', 199, 199, 279, 279, '["./1000082974-removebg-preview.png"]', ''),
    ('velvet', 'SANGUINE', 'Deep Maroon', 199, 199, 279, 279, '["./1000082975-removebg-preview.png"]', ''),
    ('magnet', 'OBSIDIAN', 'Electric Teal', 199, 199, 279, 279, '["./1000082976-removebg-preview.png"]', ''),
    ('vanilla', 'LUNARA', 'Silken Cream', 199, 199, 279, 279, '["./glooms-vanilla-bottle.png"]', ''),
    ('four-bottle-combo', 'Four Bottle Combo', '4 × 10 ml · Total 40 ml', 299, 299, 499, 499, '["./Four Colorful Glooms Perfume Bottles (1).png"]', '')
on conflict (id) do update set
    name = excluded.name,
    mini_price = excluded.mini_price,
    price = excluded.price,
    mini_original_price = excluded.mini_original_price,
    original_price = excluded.original_price,
    category = excluded.category;

create table if not exists public.profiles (
    user_id uuid primary key references auth.users(id) on delete cascade,
    full_name text not null default '',
    phone text not null default '',
    addresses jsonb not null default '[]'::jsonb check (jsonb_typeof(addresses) = 'array'),
    updated_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
drop policy if exists "Customers can read their own profile" on public.profiles;
create policy "Customers can read their own profile"
    on public.profiles for select
    to authenticated
    using (user_id = (select auth.uid()));
drop policy if exists "Customers can update their own profile" on public.profiles;
create policy "Customers can update their own profile"
    on public.profiles for update
    to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));
revoke all on public.profiles from anon, authenticated;
grant select, update on public.profiles to authenticated;

create table if not exists public.carts (
    user_id uuid not null references auth.users(id) on delete cascade,
    product_id text not null references public.products(id) on delete cascade,
    variant text not null default 'large' check (variant in ('mini', 'large', 'combo')),
    quantity integer not null check (quantity between 1 and 20),
    updated_at timestamptz not null default now(),
    primary key (user_id, product_id, variant)
);
alter table public.carts add column if not exists variant text not null default 'large';
alter table public.carts drop constraint if exists carts_variant_check;
alter table public.carts add constraint carts_variant_check check (variant in ('mini', 'large', 'combo'));
alter table public.carts drop constraint if exists carts_pkey;
alter table public.carts add constraint carts_pkey primary key (user_id, product_id, variant);

alter table public.carts enable row level security;
drop policy if exists "Customers can manage their own cart" on public.carts;
create policy "Customers can manage their own cart"
    on public.carts for all
    to authenticated
    using (user_id = (select auth.uid()))
    with check (user_id = (select auth.uid()));
revoke all on public.carts from anon, authenticated;
grant select, insert, update, delete on public.carts to authenticated;

create or replace function public.replace_my_cart(p_items jsonb)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
    customer_id uuid := auth.uid();
begin
    if customer_id is null then
        raise exception 'Sign in to update the cart.';
    end if;
    if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 18 then
        raise exception 'Cart must contain up to 18 product sizes.';
    end if;
    if exists (
        select 1
          from jsonb_array_elements(p_items) as input(item)
         where jsonb_typeof(item) is distinct from 'object'
            or jsonb_typeof(item->'product_id') is distinct from 'string'
            or (item ? 'variant' and jsonb_typeof(item->'variant') is distinct from 'string')
            or coalesce(item->>'variant', 'large') not in ('mini', 'large', 'combo')
            or jsonb_typeof(item->'quantity') is distinct from 'number'
            or (item->>'quantity') !~ '^([1-9]|1[0-9]|20)$'
    ) then
        raise exception 'Cart items contain invalid product sizes or quantities.';
    end if;
    if exists (
        select item->>'product_id', coalesce(item->>'variant', 'large')
          from jsonb_array_elements(p_items) as input(item)
         group by item->>'product_id', coalesce(item->>'variant', 'large')
        having count(*) > 1
    ) then
        raise exception 'Each product size may appear only once in the cart.';
    end if;

    delete from public.carts where user_id = customer_id;
    insert into public.carts (user_id, product_id, variant, quantity)
    select customer_id, item->>'product_id', coalesce(item->>'variant', 'large'), (item->>'quantity')::integer
      from jsonb_array_elements(p_items) as input(item);
end;
$$;
revoke all on function public.replace_my_cart(jsonb) from public, anon, authenticated;
grant execute on function public.replace_my_cart(jsonb) to authenticated;

create table if not exists public.orders (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users(id) on delete cascade,
    customer_email text not null default '',
    customer_phone text not null,
    shipping_address jsonb not null,
    items jsonb not null check (jsonb_typeof(items) = 'array'),
    amount integer not null check (amount > 0),
    currency text not null default 'INR' check (currency = 'INR'),
    payment_method text not null check (payment_method in ('razorpay', 'cod')),
    payment_status text not null check (payment_status in ('created', 'paid', 'cod_pending', 'failed')),
    order_status text not null default 'pending' check (order_status in ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled')),
    razorpay_order_id text unique,
    razorpay_payment_id text unique,
    created_at timestamptz not null default now()
);

alter table public.orders add column if not exists customer_email text not null default '';
alter table public.orders add column if not exists order_status text not null default 'pending';
alter table public.orders drop constraint if exists orders_order_status_check;
alter table public.orders add constraint orders_order_status_check
    check (order_status in ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'));

alter table public.orders enable row level security;

drop policy if exists "Customers can read their own orders" on public.orders;
create policy "Customers can read their own orders"
    on public.orders for select
    to authenticated
    using (user_id = (select auth.uid()));

revoke all on public.orders from anon, authenticated;
grant select on public.orders to authenticated;

create table if not exists public.order_email_notifications (
    id uuid primary key default gen_random_uuid(),
    order_id uuid not null references public.orders(id) on delete cascade,
    event text not null check (event in ('order-confirmation', 'payment-confirmation', 'order-shipped', 'order-delivered', 'order-cancelled')),
    status text not null check (status in ('pending', 'sent', 'skipped', 'failed')),
    created_at timestamptz not null default now(),
    unique (order_id, event)
);
alter table public.order_email_notifications enable row level security;
revoke all on public.order_email_notifications from anon, authenticated;

create index if not exists orders_user_created_at_idx on public.orders (user_id, created_at desc);
create index if not exists products_available_name_idx on public.products (is_available, name);

create or replace function public.reserve_product_stock(p_product_id text, p_quantity integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
    if coalesce(auth.role(), '') <> 'service_role' or p_quantity is null or p_quantity < 1 then
        raise exception 'Stock reservation is not authorized.';
    end if;
    update public.products
       set stock_quantity = case when stock_quantity is null then null else stock_quantity - p_quantity end,
           updated_at = now()
     where id = p_product_id
       and is_available
       and (stock_quantity is null or stock_quantity >= p_quantity);
    return found;
end;
$$;

create or replace function public.release_product_stock(p_product_id text, p_quantity integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
    if coalesce(auth.role(), '') <> 'service_role' or p_quantity is null or p_quantity < 1 then
        raise exception 'Stock release is not authorized.';
    end if;
    update public.products
       set stock_quantity = stock_quantity + p_quantity,
           updated_at = now()
     where id = p_product_id
       and stock_quantity is not null;
end;
$$;

create or replace function public.cancel_order_and_release_stock(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    target_order public.orders%rowtype;
    order_item jsonb;
begin
    if coalesce(auth.role(), '') <> 'service_role' then
        raise exception 'Order cancellation is not authorized.';
    end if;
    select * into target_order
      from public.orders
     where id = p_order_id
     for update;
    if not found then
        return null;
    end if;
    if target_order.order_status = 'cancelled' then
        return to_jsonb(target_order);
    end if;
    if target_order.payment_status = 'paid' then
        raise exception 'Paid orders require a refund before cancellation.';
    end if;
    update public.orders set order_status = 'cancelled' where id = p_order_id
      returning * into target_order;
    for order_item in select value from jsonb_array_elements(target_order.items)
    loop
        update public.products
           set stock_quantity = stock_quantity + (order_item->>'quantity')::integer,
               updated_at = now()
         where id = order_item->>'product_id'
           and stock_quantity is not null;
    end loop;
    return to_jsonb(target_order);
end;
$$;

revoke all on function public.reserve_product_stock(text, integer) from public, anon, authenticated;
grant execute on function public.reserve_product_stock(text, integer) to service_role;
revoke all on function public.release_product_stock(text, integer) from public, anon, authenticated;
grant execute on function public.release_product_stock(text, integer) to service_role;
revoke all on function public.cancel_order_and_release_stock(uuid) from public, anon, authenticated;
grant execute on function public.cancel_order_and_release_stock(uuid) to service_role;

create table if not exists public.contacts (
    id uuid primary key default gen_random_uuid(),
    name text not null check (char_length(name) between 2 and 100),
    email text not null check (char_length(email) <= 254),
    phone text not null default '' check (char_length(phone) <= 20),
    subject text not null check (char_length(subject) between 2 and 150),
    message text not null check (char_length(message) between 10 and 5000),
    created_at timestamptz not null default now()
);
alter table public.contacts enable row level security;
revoke all on public.contacts from anon, authenticated;

create table if not exists public.newsletter_subscribers (
    id uuid primary key default gen_random_uuid(),
    email text not null unique,
    subscribed_at timestamptz not null default now(),
    unsubscribed_at timestamptz
);
alter table public.newsletter_subscribers enable row level security;
revoke all on public.newsletter_subscribers from anon, authenticated;

create table if not exists public.reviews (
    id uuid primary key default gen_random_uuid(),
    product_id text not null references public.products(id) on delete cascade,
    user_id uuid not null references auth.users(id) on delete cascade,
    order_id uuid not null references public.orders(id) on delete cascade,
    rating integer not null check (rating between 1 and 5),
    review text not null check (char_length(review) between 5 and 2000),
    is_approved boolean not null default false,
    created_at timestamptz not null default now(),
    unique (product_id, user_id, order_id)
);
alter table public.reviews enable row level security;
drop policy if exists "Anyone can read approved reviews" on public.reviews;
create policy "Anyone can read approved reviews"
    on public.reviews for select
    to anon, authenticated
    using (is_approved);
revoke all on public.reviews from anon, authenticated;
grant select on public.reviews to anon, authenticated;

create or replace function public.refresh_product_rating()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
    target_product_id text;
begin
    target_product_id := coalesce(new.product_id, old.product_id);
    update public.products
       set rating = coalesce((select round(avg(rating)::numeric, 1) from public.reviews where product_id = target_product_id and is_approved), 0),
           review_count = (select count(*) from public.reviews where product_id = target_product_id and is_approved),
           updated_at = now()
     where id = target_product_id;
    if tg_op = 'DELETE' then
        return old;
    end if;
    return new;
end;
$$;

drop trigger if exists reviews_refresh_product_rating on public.reviews;
create trigger reviews_refresh_product_rating
after insert or update of rating, is_approved, product_id or delete on public.reviews
for each row execute function public.refresh_product_rating();
revoke all on function public.refresh_product_rating() from public, anon, authenticated;

create or replace function public.get_admin_overview()
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
    overview jsonb;
begin
    if coalesce(auth.role(), '') <> 'service_role' then
        raise exception 'Administrator access is required.';
    end if;
    select jsonb_build_object(
        'total_sales', coalesce(sum(amount) filter (where payment_status in ('paid', 'cod_pending')), 0),
        'total_orders', count(*),
        'pending_orders', count(*) filter (where order_status = 'pending'),
        'delivered_orders', count(*) filter (where order_status = 'delivered'),
        'total_products', (select count(*) from public.products),
        'total_customers', (select count(*) from auth.users),
        'recent_orders', coalesce((
            select jsonb_agg(to_jsonb(recent))
              from (
                select id, amount, payment_status, order_status, created_at
                  from public.orders
                 order by created_at desc
                 limit 10
              ) recent
        ), '[]'::jsonb)
    ) into overview
      from public.orders;
    return overview;
end;
$$;
revoke all on function public.get_admin_overview() from public, anon, authenticated;
grant execute on function public.get_admin_overview() to service_role;
