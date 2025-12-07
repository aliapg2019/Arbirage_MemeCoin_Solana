// index.js
const axios = require('axios');
const BigNumber = require('bignumber.js');
const fs = require('fs');

// CONFIGURATION - All parameters are configurable
const CONFIG = {
  INVESTMENT_SOL: new BigNumber(0.25),
  DEFAULT_SWAP_FEE_PERCENT: new BigNumber(0.003), // 0.3%
  SLIPPAGE_SENSITIVITY: new BigNumber(0.1),
  MIN_SPREAD_PERCENT: new BigNumber(0.5),
  MIN_LIQUIDITY_USD: new BigNumber(10000), // Minimum liquidity filter - 10K USD
  
  // Dexscreener API Endpoints from documentation
  DEXSCREENER_TRENDING_URL: 'https://api.dexscreener.com/token-boosts/top/v1', // Most active boosts as trending
  DEXSCREENER_TOKEN_PAIRS_URL: 'https://api.dexscreener.com/token-pairs/v1', // Get pools for token
  DEXSCREENER_SEARCH_URL: 'https://api.dexscreener.com/latest/dex/search', // Search pairs
  DEXSCREENER_MULTI_PAIRS_URL: 'https://api.dexscreener.com/tokens/v1', // Get multiple pairs by token addresses
  
  COINGECKO_SIMPLE_PRICE_URL: 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
  
  MAX_TOKENS_TO_SCAN: 30,
  REQUEST_DELAY_MS: 1200, // Respect 50 RPM rate limit (60/50 = 1.2s)
  MAX_RETRIES: 3,
  RETRY_DELAY_MS: 2000,
  USE_MOCK_DATA: false, // Set to true for testing with mock data
  
  // Network fees (estimated)
  SOLANA_TX_FEE: new BigNumber(0.000005), // SOL per transaction
  AGGREGATOR_FEE_PERCENT: new BigNumber(0.001) // 0.1% for Jupiter etc.
};

// Main Arbitrage Bot Class
class SolanaArbitrageBot {
  constructor() {
    this.solPriceUSD = new BigNumber(0);
    this.opportunities = [];
    this.processedTokens = new Set();
  }

  // Utility function for delays between requests
  async delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // HTTP request with retry logic and rate limit respect
  async fetchWithRetry(url, retries = CONFIG.MAX_RETRIES) {
    for (let i = 0; i < retries; i++) {
      try {
        console.log(`🔗 Fetching: ${url}`);
        const response = await axios.get(url, { 
          timeout: 15000,
          headers: {
            'User-Agent': 'ArbitrageBot/1.0'
          }
        });
        return response.data;
      } catch (error) {
        console.warn(`⚠️ Request failed (attempt ${i + 1}/${retries}): ${error.message}`);
        if (i === retries - 1) throw error;
        await this.delay(CONFIG.RETRY_DELAY_MS * (i + 1));
      }
    }
  }

  // Get SOL price from CoinGecko
  async fetchSolPrice() {
    try {
      console.log('📡 Fetching SOL price from CoinGecko...');
      const data = await this.fetchWithRetry(CONFIG.COINGECKO_SIMPLE_PRICE_URL);
      this.solPriceUSD = new BigNumber(data.solana.usd);
      console.log(`💰 SOL Price: $${this.solPriceUSD.toString()}`);
    } catch (error) {
      console.warn('⚠️ Failed to fetch SOL price, using fallback $100');
      this.solPriceUSD = new BigNumber(100); // Fallback price
    }
  }

  // Get trending tokens (using top boosted tokens endpoint)
  async fetchTrendingTokens() {
    console.log('📊 Fetching trending tokens from Dexscreener...');
    
    if (CONFIG.USE_MOCK_DATA) {
      return this.getMockTrendingTokens();
    }

    try {
      const data = await this.fetchWithRetry(CONFIG.DEXSCREENER_TRENDING_URL);
      
      // Process response structure based on documentation
      let tokens = [];
      if (data && typeof data === 'object') {
        // Single token object or array handling
        if (Array.isArray(data)) {
          tokens = data;
        } else {
          tokens = [data];
        }
      }

      console.log(`✅ Found ${tokens.length} trending tokens`);
      return tokens.slice(0, CONFIG.MAX_TOKENS_TO_SCAN);
    } catch (error) {
      console.error('❌ Error fetching trending tokens:', error.message);
      return CONFIG.USE_MOCK_DATA ? this.getMockTrendingTokens() : [];
    }
  }

  // Get token symbol with fallback to address
  getTokenSymbol(token) {
    const symbol = token.symbol || token.baseToken?.symbol;
    const address = token.tokenAddress || token.address;
    
    if (symbol && symbol !== 'UNKNOWN' && symbol !== 'unknown') {
      return symbol;
    }
    
    // Return first 6 and last 4 characters of address for readability
    if (address && address.length > 10) {
      return `${address.slice(0, 6)}...${address.slice(-4)}`;
    }
    
    return 'UNKNOWN_TOKEN';
  }

  // Get all pools for a specific token with liquidity filter
  async fetchTokenPools(tokenAddress) {
    if (this.processedTokens.has(tokenAddress)) {
      return [];
    }
    this.processedTokens.add(tokenAddress);

    if (CONFIG.USE_MOCK_DATA) {
      return this.getMockPools(tokenAddress);
    }

    try {
      await this.delay(CONFIG.REQUEST_DELAY_MS); // Rate limiting
      
      const url = `${CONFIG.DEXSCREENER_TOKEN_PAIRS_URL}/solana/${tokenAddress}`;
      const data = await this.fetchWithRetry(url);
      
      let pools = [];
      if (Array.isArray(data)) {
        pools = data.filter(pool => {
          // Check basic requirements
          if (pool.chainId !== 'solana' || !pool.baseToken || !pool.quoteToken || !pool.priceUsd) {
            return false;
          }
          
          // Check price validity
          if (!new BigNumber(pool.priceUsd).gt(0)) {
            return false;
          }
          
          // Check liquidity filter - minimum $10K liquidity
          const liquidityUSD = new BigNumber(pool.liquidity?.usd || pool.liquidityUsd || 0);
          if (liquidityUSD.lt(CONFIG.MIN_LIQUIDITY_USD)) {
            return false;
          }
          
          return true;
        });
      }

      console.log(`📈 Found ${pools.length} pools with sufficient liquidity for token ${this.getTokenSymbol({ tokenAddress })}`);
      return pools;
    } catch (error) {
      console.error(`❌ Error fetching pools for token ${tokenAddress}:`, error.message);
      return [];
    }
  }

  // Calculate exact swap output using constant product formula
  calculateExactSwap(reserveIn, reserveOut, amountIn, feePercent = CONFIG.DEFAULT_SWAP_FEE_PERCENT) {
    const amountInAfterFee = new BigNumber(amountIn).times(new BigNumber(1).minus(feePercent));
    const reserveInBN = new BigNumber(reserveIn);
    const reserveOutBN = new BigNumber(reserveOut);
    
    // Constant product formula: amountOut = (reserveOut * amountInAfterFee) / (reserveIn + amountInAfterFee)
    const amountOut = reserveOutBN.times(amountInAfterFee).div(reserveInBN.plus(amountInAfterFee));
    
    // Calculate price impact
    const spotPriceBefore = reserveOutBN.div(reserveInBN);
    const spotPriceAfter = reserveOutBN.minus(amountOut).div(reserveInBN.plus(amountInAfterFee));
    const priceImpact = new BigNumber(1).minus(spotPriceAfter.div(spotPriceBefore));
    
    return {
      amountOut: amountOut,
      priceImpact: priceImpact.times(100), // Convert to percentage
      spotPriceBefore: spotPriceBefore,
      spotPriceAfter: spotPriceAfter
    };
  }

  // Calculate approximate price impact based on liquidity
  calculateApproximateImpact(investmentUSD, liquidityUSD, sensitivity = CONFIG.SLIPPAGE_SENSITIVITY) {
    if (new BigNumber(liquidityUSD).lte(0)) {
      return new BigNumber(0.5); // Maximum impact for zero liquidity
    }
    
    const impact = sensitivity.times(investmentUSD).div(liquidityUSD);
    return BigNumber.min(impact, new BigNumber(0.5)); // Cap at 50%
  }

  // Simulate complete arbitrage path
  simulateArbitrage(poolA, poolB, investmentSOL) {
    try {
      const investmentUSD = investmentSOL.times(this.solPriceUSD);
      
      // Step 1: Buy token from Pool A (SOL/USDC → Token)
      let tokenAmount, impactA, usdSpent;
      
      // Try to use reserves for exact calculation if available
      const hasReservesA = poolA.reserve0 && poolA.reserve1;
      
      if (hasReservesA) {
        // Assuming reserve0 = token, reserve1 = USD
        const result = this.calculateExactSwap(
          poolA.reserve1, // USD reserve
          poolA.reserve0, // token reserve  
          investmentUSD.toString()
        );
        tokenAmount = result.amountOut;
        impactA = result.priceImpact;
        usdSpent = investmentUSD;
      } else {
        // Approximate calculation based on liquidity
        const liquidityA = new BigNumber(poolA.liquidity?.usd || poolA.liquidityUsd || 1000);
        impactA = this.calculateApproximateImpact(investmentUSD, liquidityA).times(100);
        
        const effectivePriceA = new BigNumber(poolA.priceUsd).times(new BigNumber(1).plus(impactA.div(100)));
        tokenAmount = investmentUSD.div(effectivePriceA);
        usdSpent = investmentUSD;
      }

      // Apply swap fee
      const tokenAmountAfterFee = tokenAmount.times(new BigNumber(1).minus(CONFIG.DEFAULT_SWAP_FEE_PERCENT));

      // Step 2: Sell token in Pool B (Token → SOL/USDC)
      let usdProceeds, impactB;
      
      const hasReservesB = poolB.reserve0 && poolB.reserve1;
      
      if (hasReservesB) {
        // Assuming reserve0 = token, reserve1 = USD
        const result = this.calculateExactSwap(
          poolB.reserve0, // token reserve
          poolB.reserve1, // USD reserve
          tokenAmountAfterFee.toString()
        );
        usdProceeds = result.amountOut;
        impactB = result.priceImpact;
      } else {
        const liquidityB = new BigNumber(poolB.liquidity?.usd || poolB.liquidityUsd || 1000);
        impactB = this.calculateApproximateImpact(
          tokenAmountAfterFee.times(new BigNumber(poolB.priceUsd)),
          liquidityB
        ).times(100);
        
        const effectivePriceB = new BigNumber(poolB.priceUsd).times(new BigNumber(1).minus(impactB.div(100)));
        usdProceeds = tokenAmountAfterFee.times(effectivePriceB);
      }

      // Apply second swap fee
      usdProceeds = usdProceeds.times(new BigNumber(1).minus(CONFIG.DEFAULT_SWAP_FEE_PERCENT));

      // Calculate network and aggregator fees
      const networkFeeUSD = CONFIG.SOLANA_TX_FEE.times(this.solPriceUSD).times(3); // 3 transactions
      const aggregatorFeeUSD = usdProceeds.times(CONFIG.AGGREGATOR_FEE_PERCENT);
      
      const totalFeesUSD = networkFeeUSD.plus(aggregatorFeeUSD);
      const finalProceedsUSD = usdProceeds.minus(totalFeesUSD);

      // Convert to SOL and calculate profit
      const proceedsSOL = finalProceedsUSD.div(this.solPriceUSD);
      const profitUSD = finalProceedsUSD.minus(investmentUSD);
      const profitSOL = proceedsSOL.minus(investmentSOL);

      // Calculate spread percentage
      const spreadPercent = new BigNumber(poolB.priceUsd).minus(new BigNumber(poolA.priceUsd))
        .div(new BigNumber(poolA.priceUsd))
        .times(100);

      return {
        tokenAmount: tokenAmount.toString(),
        usdSpent: usdSpent.toString(),
        usdProceeds: finalProceedsUSD.toString(),
        profitUSD: profitUSD.toString(),
        profitSOL: profitSOL.toString(),
        spreadPercent: spreadPercent.toString(),
        impactA_percent: impactA.toString(),
        impactB_percent: impactB.toString(),
        feesUSD: totalFeesUSD.toString(),
        success: profitUSD.gt(0)
      };
    } catch (error) {
      console.error('Error in arbitrage simulation:', error);
      return { success: false };
    }
  }

  // Analyze a single token for arbitrage opportunities
  async analyzeToken(token) {
    const tokenAddress = token.tokenAddress;
    const tokenSymbol = this.getTokenSymbol(token);
    
    console.log(`🔍 Analyzing token ${tokenSymbol} (${tokenAddress})...`);
    
    const pools = await this.fetchTokenPools(tokenAddress);
    
    if (pools.length < 2) {
      console.log(`⚠️ Not enough pools with sufficient liquidity for ${tokenSymbol}, skipping...`);
      return [];
    }

    const opportunities = [];

    // Check all possible pool combinations
    for (let i = 0; i < pools.length; i++) {
      for (let j = 0; j < pools.length; j++) {
        if (i === j) continue;

        const poolA = pools[i];
        const poolB = pools[j];

        // Only consider if Pool A price is lower than Pool B
        if (new BigNumber(poolA.priceUsd).gte(new BigNumber(poolB.priceUsd))) {
          continue;
        }

        const result = this.simulateArbitrage(poolA, poolB, CONFIG.INVESTMENT_SOL);

        if (result.success && 
            new BigNumber(result.profitUSD).gt(0) && 
            new BigNumber(result.spreadPercent).gte(CONFIG.MIN_SPREAD_PERCENT) &&
            new BigNumber(result.impactA_percent).lt(50) &&
            new BigNumber(result.impactB_percent).lt(50)) {
          
          opportunities.push({
            tokenSymbol,
            tokenAddress,
            poolA: {
              id: poolA.pairAddress,
              dex: poolA.dexId,
              priceUsd: poolA.priceUsd,
              liquidityUsd: poolA.liquidity?.usd || poolA.liquidityUsd,
              baseToken: poolA.baseToken,
              quoteToken: poolA.quoteToken,
              reserves: poolA.reserve0 ? {
                reserve0: poolA.reserve0,
                reserve1: poolA.reserve1
              } : undefined
            },
            poolB: {
              id: poolB.pairAddress,
              dex: poolB.dexId,
              priceUsd: poolB.priceUsd,
              liquidityUsd: poolB.liquidity?.usd || poolB.liquidityUsd,
              baseToken: poolB.baseToken,
              quoteToken: poolB.quoteToken,
              reserves: poolB.reserve0 ? {
                reserve0: poolB.reserve0,
                reserve1: poolB.reserve1
              } : undefined
            },
            spreadPercent: result.spreadPercent,
            impactA_percent: result.impactA_percent,
            impactB_percent: result.impactB_percent,
            investmentSOL: CONFIG.INVESTMENT_SOL.toString(),
            investmentUSD: result.usdSpent,
            proceedsUSD: result.usdProceeds,
            profitUSD: result.profitUSD,
            profitSOL: result.profitSOL,
            feesUSD: result.feesUSD
          });
        }
      }
    }

    if (opportunities.length > 0) {
      console.log(`🎯 Found ${opportunities.length} opportunities for ${tokenSymbol}`);
    }

    return opportunities;
  }

  // Main scanning function
  async run() {
    console.log('🚀 Starting Solana Arbitrage Bot...\n');
    console.log('⚠️ SECURITY WARNING: This is simulation only. No real transactions are executed.');
    console.log('⚠️ Always test with small amounts and verify security before real trading.\n');
    console.log(`📊 Configuration: Min Liquidity $${CONFIG.MIN_LIQUIDITY_USD.toString()}, Min Spread ${CONFIG.MIN_SPREAD_PERCENT.toString()}%\n`);
    
    await this.fetchSolPrice();
    const trendingTokens = await this.fetchTrendingTokens();
    
    console.log(`\n📈 Scanning ${trendingTokens.length} tokens for arbitrage opportunities...\n`);
    
    this.opportunities = [];

    for (const token of trendingTokens) {
      try {
        const tokenOpportunities = await this.analyzeToken(token);
        this.opportunities.push(...tokenOpportunities);
      } catch (error) {
        console.error(`Error analyzing token ${this.getTokenSymbol(token)}:`, error.message);
      }
    }

    // Sort by profit (descending)
    this.opportunities.sort((a, b) => new BigNumber(b.profitUSD).comparedTo(new BigNumber(a.profitUSD)));

    // Display results
    this.displayResults();
    
    // Save to file
    this.saveToFile();
    
    return this.opportunities;
  }

  // Display formatted results
  displayResults() {
    console.log('\n' + '='.repeat(80));
    console.log('📊 ARBITRAGE SCAN RESULTS');
    console.log('='.repeat(80));
    
    if (this.opportunities.length === 0) {
      console.log('❌ No profitable opportunities found');
      return;
    }

    console.log(`✅ Found ${this.opportunities.length} profitable opportunities:\n`);

    this.opportunities.forEach((opp, index) => {
      console.log(`🎯 OPPORTUNITY ${index + 1}:`);
      console.log(`   Token: ${opp.tokenSymbol}`);
      console.log(`   Pool A (${opp.poolA.dex}): $${opp.poolA.priceUsd} - Liquidity: $${this.formatNumber(opp.poolA.liquidityUsd)}`);
      console.log(`   Pool B (${opp.poolB.dex}): $${opp.poolB.priceUsd} - Liquidity: $${this.formatNumber(opp.poolB.liquidityUsd)}`);
      console.log(`   Spread: ${new BigNumber(opp.spreadPercent).toFixed(2)}%`);
      console.log(`   Impact A: ${new BigNumber(opp.impactA_percent).toFixed(2)}% | Impact B: ${new BigNumber(opp.impactB_percent).toFixed(2)}%`);
      console.log(`   Investment: ${opp.investmentSOL} SOL ($${this.formatNumber(opp.investmentUSD)})`);
      console.log(`   Fees: $${this.formatNumber(opp.feesUSD)}`);
      console.log(`   Net Profit: $${this.formatNumber(opp.profitUSD)} (${new BigNumber(opp.profitSOL).toFixed(6)} SOL)`);
      console.log('-'.repeat(60));
    });
  }

  // Save results to JSON file
  saveToFile() {
    try {
      const resultData = {
        timestamp: new Date().toISOString(),
        solPriceUSD: this.solPriceUSD.toString(),
        config: {
          investmentSOL: CONFIG.INVESTMENT_SOL.toString(),
          minSpreadPercent: CONFIG.MIN_SPREAD_PERCENT.toString(),
          minLiquidityUSD: CONFIG.MIN_LIQUIDITY_USD.toString()
        },
        opportunities: this.opportunities
      };
      
      fs.writeFileSync('opportunities.json', JSON.stringify(resultData, null, 2));
      console.log('\n💾 Results saved to opportunities.json');
    } catch (error) {
      console.error('Error saving results to file:', error.message);
    }
  }

  // Format numbers for display
  formatNumber(num) {
    return new BigNumber(num).toFixed(2);
  }

  // Mock data for testing
  getMockTrendingTokens() {
    return [
      {
        tokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        symbol: 'USDC',
        name: 'USD Coin'
      },
      {
        tokenAddress: 'So11111111111111111111111111111111111111112',
        symbol: 'SOL',
        name: 'Wrapped SOL'
      },
      {
        tokenAddress: 'A5SXjvzRU4KtR3Lrys8PpLZQvPojPqvnv5bJVHWYy3JV',
        symbol: 'UNKNOWN', // Test case for unknown symbol
        name: 'Unknown Token'
      }
    ];
  }

  getMockPools(tokenAddress) {
    const mockPools = {
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': [
        {
          pairAddress: 'pool1_usdc',
          dexId: 'raydium',
          priceUsd: '0.99',
          liquidity: { usd: '15000' }, // Above 10K threshold
          baseToken: { symbol: 'USDC' },
          quoteToken: { symbol: 'SOL' },
          reserve0: '500000',
          reserve1: '505050'
        },
        {
          pairAddress: 'pool2_usdc',
          dexId: 'orca',
          priceUsd: '1.01',
          liquidity: { usd: '25000' }, // Above 10K threshold
          baseToken: { symbol: 'USDC' },
          quoteToken: { symbol: 'SOL' },
          reserve0: '1000000',
          reserve1: '990099'
        },
        {
          pairAddress: 'pool3_usdc_low_liquidity',
          dexId: 'jupiter',
          priceUsd: '1.02',
          liquidity: { usd: '5000' }, // Below 10K threshold - should be filtered out
          baseToken: { symbol: 'USDC' },
          quoteToken: { symbol: 'SOL' }
        }
      ],
      'So11111111111111111111111111111111111111112': [
        {
          pairAddress: 'pool3_sol',
          dexId: 'raydium',
          priceUsd: '95.50',
          liquidity: { usd: '50000' }, // Above 10K threshold
          baseToken: { symbol: 'SOL' },
          quoteToken: { symbol: 'USDC' }
        },
        {
          pairAddress: 'pool4_sol',
          dexId: 'orca',
          priceUsd: '96.00',
          liquidity: { usd: '60000' }, // Above 10K threshold
          baseToken: { symbol: 'SOL' },
          quoteToken: { symbol: 'USDC' }
        }
      ],
      'A5SXjvzRU4KtR3Lrys8PpLZQvPojPqvnv5bJVHWYy3JV': [
        {
          pairAddress: 'pool5_unknown',
          dexId: 'raydium',
          priceUsd: '1.50',
          liquidity: { usd: '15000' }, // Above 10K threshold
          baseToken: { symbol: 'UNKNOWN' },
          quoteToken: { symbol: 'USDC' }
        },
        {
          pairAddress: 'pool6_unknown',
          dexId: 'orca',
          priceUsd: '1.55',
          liquidity: { usd: '20000' }, // Above 10K threshold
          baseToken: { symbol: 'UNKNOWN' },
          quoteToken: { symbol: 'USDC' }
        }
      ]
    };
    
    return mockPools[tokenAddress] || [];
  }
}

// Main execution function
async function main() {
  const bot = new SolanaArbitrageBot();
  
  try {
    await bot.run();
  } catch (error) {
    console.error('❌ Unexpected error:', error);
  }
}

// Security warning
console.log(`\n🔐 SECURITY DISCLAIMER:
This code is for simulation and educational purposes only.
It does NOT execute real transactions or connect to any wallet.
For real trading, additional security checks, wallet integration,
and thorough testing are REQUIRED.
Never use with mainnet assets without proper security audit.
`);

// Execute if run directly
if (require.main === module) {
  main();
}

module.exports = SolanaArbitrageBot;