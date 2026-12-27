<?php
// A shop with one product, of which there is one. Everything in it is made up. Run once, from the command line of the container.
define( 'WP_INSTALLING', $argv[1] === 'wordpress' );
$_SERVER['HTTP_HOST'] = 'localhost';
require '/var/www/html/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';

if ( $argv[1] === 'wordpress' ) {
	wp_install( 'A synthetic shop', 'keeper', 'keeper@example.test', false, '', bin2hex( random_bytes( 16 ) ) );
	update_option( 'permalink_structure', '/index.php/%postname%/' );
	$zip = new ZipArchive();
	if ( $zip->open( '/tmp/woocommerce.zip' ) !== true || ! $zip->extractTo( WP_PLUGIN_DIR ) ) {
		exit( 1 );
	}
	exit( 0 );
}
if ( $argv[1] === 'activate' ) {
	$result = activate_plugin( 'woocommerce/woocommerce.php' );
	exit( is_wp_error( $result ) ? 1 : 0 );
}
if ( $argv[1] === 'shop' ) {
	WC_Install::install();
	update_option( 'woocommerce_coming_soon', 'no' );
	update_option( 'woocommerce_manage_stock', 'yes' );
	update_option( 'woocommerce_hold_stock_minutes', '60' );
	update_option( 'woocommerce_enable_guest_checkout', 'yes' );
	update_option( 'woocommerce_default_country', 'DE' );
	update_option( 'woocommerce_cod_settings', array( 'enabled' => 'yes', 'title' => 'Cash on delivery', 'enable_for_virtual' => 'yes' ) );
	flush_rewrite_rules( false );
	exit( 0 );
}
// Where the shop keeps its orders. It has none at this point that it would have to carry over.
if ( $argv[1] === 'posts' || $argv[1] === 'wc_orders' ) {
	foreach ( wc_get_orders( array( 'limit' => -1 ) ) as $order ) {
		$order->delete( true );
	}
	if ( $argv[1] === 'wc_orders' ) {
		wc_get_container()->get( Automattic\WooCommerce\Internal\DataStores\Orders\DataSynchronizer::class )->create_database_tables();
	}
	update_option( 'woocommerce_custom_orders_table_enabled', $argv[1] === 'wc_orders' ? 'yes' : 'no' );
	exit( 0 );
}
exit( 2 );
