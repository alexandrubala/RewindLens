<?php
// One round: one unit, two customers with a cart each. The first checkout is held at the gate, the second is sent meanwhile, and then the
// first may go on. Prints what both were told, and what the database holds afterwards, as one line of JSON.
$place = $argv[1];
define( 'BASE', 'http://localhost/index.php/wp-json/wc/store/v1' );
$_SERVER['HTTP_HOST'] = 'localhost';
require '/var/www/html/wp-load.php';

$product = new WC_Product_Simple();
$product->set_props( array( 'name' => 'Lamp', 'regular_price' => '52', 'virtual' => true, 'manage_stock' => true, 'stock_quantity' => 1, 'backorders' => 'no', 'status' => 'publish' ) );
$id = $product->save();
array_map( 'unlink', glob( '/gate/*' ) );

function ask( string $method, string $path, ?array $body, array $headers ) {
	$handle = curl_init( BASE . $path );
	$sent   = array( 'Content-Type: application/json' );
	foreach ( $headers as $name => $value ) {
		$sent[] = "$name: $value";
	}
	curl_setopt_array( $handle, array( CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_HEADER => true, CURLOPT_HTTPHEADER => $sent, CURLOPT_TIMEOUT => 90 ) );
	if ( $body !== null ) {
		curl_setopt( $handle, CURLOPT_POSTFIELDS, json_encode( $body ) );
	}
	return $handle;
}
function answer( $handle, ?string $raw = null ): array {
	$raw  ??= curl_exec( $handle );
	$size   = curl_getinfo( $handle, CURLINFO_HEADER_SIZE );
	preg_match( '/^cart-token:\s*(\S+)/mi', substr( $raw, 0, $size ), $token );
	return array( 'status' => curl_getinfo( $handle, CURLINFO_RESPONSE_CODE ), 'body' => json_decode( substr( $raw, $size ), true ), 'token' => $token[1] ?? null );
}
function customer( int $id ): string {
	$token = answer( ask( 'GET', '/cart', null, array() ) )['token'];
	$added = answer( ask( 'POST', '/cart/add-item', array( 'id' => $id, 'quantity' => 1 ), array( 'Cart-Token' => $token ) ) );
	if ( $added['status'] !== 201 ) {
		fwrite( STDERR, 'the cart did not take it: ' . $added['status'] . ' ' . ( $added['body']['code'] ?? '' ) . "\n" );
		exit( 1 );
	}
	return $token;
}
function order( string $name ): array {
	$address = array( 'first_name' => $name, 'last_name' => 'Example', 'address_1' => 'Example Street 1', 'city' => 'Berlin', 'postcode' => '10115', 'country' => 'DE', 'state' => 'DE-BE', 'email' => strtolower( $name ) . '@example.test', 'phone' => '' );
	return array( 'billing_address' => $address, 'payment_method' => 'cod' );
}

$first  = customer( $id );
$second = customer( $id );
$held   = ask( 'POST', '/checkout', order( 'First' ), array( 'Cart-Token' => $first, 'X-RewindLens-Gate' => $place ) );
$both   = curl_multi_init();
curl_multi_add_handle( $both, $held );
$until = microtime( true ) + 60;
do {
	curl_multi_exec( $both, $running );
	curl_multi_select( $both, 0.02 );
	clearstatcache();
} while ( $running && ! file_exists( '/gate/reached' ) && microtime( true ) < $until );
$reached = file_exists( '/gate/reached' );

global $wpdb;
$hpos   = Automattic\WooCommerce\Utilities\OrderUtil::custom_orders_table_usage_is_enabled();
$orders = $hpos ? "SELECT status FROM {$wpdb->prefix}wc_orders WHERE id = %d" : "SELECT post_status FROM {$wpdb->posts} WHERE ID = %d";
// While the first one waits: the status of its order, its hold, and the stock, all as the database has them.
$hold = $wpdb->get_row( $wpdb->prepare( "SELECT order_id, stock_quantity FROM {$wpdb->wc_reserved_stock} WHERE product_id = %d", $id ) );
$then = array( 'status' => $hold ? $wpdb->get_var( $wpdb->prepare( $orders, $hold->order_id ) ) : null, 'held' => $hold ? (int) $hold->stock_quantity : 0, 'stock' => (int) $wpdb->get_var( $wpdb->prepare( "SELECT meta_value FROM {$wpdb->postmeta} WHERE post_id = %d AND meta_key = '_stock'", $id ) ) );

$two = answer( ask( 'POST', '/checkout', order( 'Second' ), array( 'Cart-Token' => $second ) ) );
touch( '/gate/open' );
do {
	curl_multi_exec( $both, $running );
	curl_multi_select( $both, 0.02 );
} while ( $running );
$one = answer( $held, curl_multi_getcontent( $held ) );

$told   = fn( array $answer ) => array( 'http' => $answer['status'], 'says' => $answer['body']['status'] ?? $answer['body']['code'] ?? null );
$placed = array_values( array_filter( array( $one['body']['order_id'] ?? null, $two['body']['order_id'] ?? null ) ) );
echo json_encode( array(
	'gate' => $place, 'reached' => $reached, 'ordersIn' => $hpos ? 'wc_orders' : 'posts', 'whileTheFirstWaits' => $then, 'first' => $told( $one ), 'second' => $told( $two ),
	'orders' => array_map( fn( $order ) => $wpdb->get_var( $wpdb->prepare( $orders, $order ) ), $placed ),
	'stock' => (int) $wpdb->get_var( $wpdb->prepare( "SELECT meta_value FROM {$wpdb->postmeta} WHERE post_id = %d AND meta_key = '_stock'", $id ) ),
) ), "\n";
