<?php
/**
 * Plugin Name: A gate for one checkout
 *
 * Written for this check, and for nothing else. It changes nothing that WooCommerce does. It only makes one checkout wait where every
 * extension may do its work anyway, on one of two public hooks:
 *
 *   before  the filter on the status that cash on delivery is about to give the order. The order is still pending.
 *   after   the first thing that runs once the order is "processing". WooCommerce takes the units off the stock later on this same hook, at priority 10.
 *
 * Which checkout waits and where, it says itself in a header. It goes on when there is a file named `open`.
 */
defined( 'ABSPATH' ) || exit;

function rewindlens_wait_at( string $place ): void {
	if ( ( $_SERVER['HTTP_X_REWINDLENS_GATE'] ?? '' ) !== $place ) {
		return;
	}
	touch( '/gate/reached' );
	for ( $waited = 0; ! file_exists( '/gate/open' ); $waited += 10 ) {
		if ( $waited > 60000 ) {
			throw new RuntimeException( 'nobody opened the gate' );
		}
		usleep( 10000 );
		clearstatcache();
	}
}

add_filter(
	'woocommerce_cod_process_payment_order_status',
	function ( $status ) {
		rewindlens_wait_at( 'before' );
		return $status;
	}
);
add_action( 'woocommerce_order_status_processing', fn() => rewindlens_wait_at( 'after' ), 1 );
