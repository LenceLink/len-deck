import { useMemo, useState } from "react";
import { FiCheck, FiExternalLink, FiGlobe, FiSearch, FiShare2, FiX } from "react-icons/fi";
import { isZhLocale, useI18n, useT } from "../../i18n";
import { MCP_MARKETS } from "../../mcp-catalog";
import { copyTextToClipboard } from "../../use-copy-feedback";

export type McpMarketCategoryFilter = "all" | "cn" | "marketplace" | "community" | "official";

export function McpMarketView() {
	const t = useT();
	const { locale } = useI18n();
	const [marketCategory, setMarketCategory] = useState<McpMarketCategoryFilter>("all");
	const [marketSearch, setMarketSearch] = useState<string>("");
	const [copiedMarketId, setCopiedMarketId] = useState<string | null>(null);

	const handleCopyMarketUrl = (id: string, url: string) => {
		void copyTextToClipboard(url).then((ok) => {
			if (!ok) return;
			setCopiedMarketId(id);
			setTimeout(() => setCopiedMarketId(null), 1500);
		});
	};

	const filteredMcpMarkets = useMemo(() => {
		const q = marketSearch.trim().toLowerCase();
		return MCP_MARKETS.filter((item) => {
			if (marketCategory === "cn" && item.region !== "cn") return false;
			if (marketCategory === "marketplace" && item.category !== "marketplace") return false;
			if (marketCategory === "community" && item.category !== "community") return false;
			if (marketCategory === "official" && item.category !== "official" && item.category !== "directory") {
				return false;
			}
			if (!q) return true;
			const matchName = item.name.toLowerCase().includes(q) || item.nameZh.toLowerCase().includes(q);
			const matchDesc = item.description.toLowerCase().includes(q) || item.descriptionZh.toLowerCase().includes(q);
			const matchUrl = item.url.toLowerCase().includes(q);
			const matchTags = item.tags?.some((tag) => tag.toLowerCase().includes(q));
			return matchName || matchDesc || matchUrl || matchTags;
		});
	}, [marketCategory, marketSearch]);

	return (
		<div className="mcp-market-view skill-market-view">
			<div className="mcp-market-toolbar">
				<div className="mcp-search-wrap">
					<FiSearch className="mcp-search-icon" />
					<input
						type="text"
						className="set-input mcp-search-input"
						placeholder={t("mcpMarketSearchPlaceholder")}
						value={marketSearch}
						onChange={(e) => setMarketSearch(e.target.value)}
					/>
					{marketSearch && (
						<button type="button" className="mcp-search-clear" onClick={() => setMarketSearch("")}>
							<FiX />
						</button>
					)}
				</div>
				<div className="mcp-category-chips">
					{[
						{ id: "all", label: `${t("mcpCatAll")} (${MCP_MARKETS.length})` },
						{
							id: "cn",
							label: `${t("mcpCatCn")} (${MCP_MARKETS.filter((m) => m.region === "cn").length})`,
						},
						{
							id: "marketplace",
							label: `${t("mcpCatMarketplace")} (${MCP_MARKETS.filter((m) => m.category === "marketplace").length})`,
						},
						{
							id: "community",
							label: `${t("mcpCatCommunity")} (${MCP_MARKETS.filter((m) => m.category === "community").length})`,
						},
						{
							id: "official",
							label: `${t("mcpCatOfficial")} (${MCP_MARKETS.filter((m) => m.category === "official" || m.category === "directory").length})`,
						},
					].map((cat) => (
						<button
							key={cat.id}
							type="button"
							className={`mcp-cat-chip${marketCategory === cat.id ? " active" : ""}`}
							onClick={() => setMarketCategory(cat.id as McpMarketCategoryFilter)}
						>
							{cat.label}
						</button>
					))}
				</div>
			</div>

			{filteredMcpMarkets.length === 0 ? (
				<div className="mcp-empty-card">
					<div className="mcp-empty-icon">
						<FiSearch />
					</div>
					<div className="mcp-empty-title">{t("mcpMarketEmpty")}</div>
					<button
						type="button"
						className="mcp-mini-btn"
						onClick={() => {
							setMarketSearch("");
							setMarketCategory("all");
						}}
					>
						{t("mcpMarketEmptyClear")}
					</button>
				</div>
			) : (
				<div className="mcp-market-grid">
					{filteredMcpMarkets.map((market) => {
						const descText = isZhLocale(locale) ? market.descriptionZh : market.description;
						const badgeText = isZhLocale(locale) ? market.badgeZh || market.badge : market.badge || market.badgeZh;

						return (
							<div key={market.id} className="mcp-market-card skill-market-card">
								<div className="mcp-market-card-head">
									<div className="mcp-market-title-wrap">
										<span className="mcp-market-name">{market.name}</span>
										{isZhLocale(locale) && market.nameZh !== market.name && (
											<span className="mcp-market-subname">({market.nameZh})</span>
										)}
									</div>
									{badgeText && <span className="mcp-badge-official">{badgeText}</span>}
								</div>

								<p className="mcp-market-desc">{descText}</p>

								<div className="skill-market-url-row" title={market.url}>
									<FiGlobe className="skill-market-url-icon" />
									<span className="skill-market-url-text">{market.url}</span>
								</div>

								{market.tags && market.tags.length > 0 && (
									<div className="skill-market-tags">
										{market.tags.map((tag) => (
											<span key={tag} className="skill-market-tag-chip">
												#{tag}
											</span>
										))}
									</div>
								)}

								<div className="skill-market-card-actions">
									<button
										type="button"
										className="skill-market-copy-btn"
										title={market.url}
										onClick={() => handleCopyMarketUrl(market.id, market.url)}
									>
										{copiedMarketId === market.id ? (
											<>
												<FiCheck />
												<span>{t("mcpMarketCopied")}</span>
											</>
										) : (
											<>
												<FiShare2 />
												<span>{t("mcpMarketCopyLink")}</span>
											</>
										)}
									</button>
									<a
										href={market.url}
										target="_blank"
										rel="noopener noreferrer"
										className="skill-market-open-btn"
										title={t("mcpMarketVisit")}
									>
										<span>{t("mcpMarketVisit")}</span>
										<FiExternalLink />
									</a>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
